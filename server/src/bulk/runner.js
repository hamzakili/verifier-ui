/**
 * Background processor for Bulk Verification Jobs.
 *
 * Jobs are independent: several jobs (of the same or different owners) run at the same time, and
 * nothing one job does (its emails, failure, pause, cancel) blocks or changes another job. The
 * only shared limits are capacity (BULK_MAX_CONCURRENT_JOBS) and the provider's request limiters.
 *
 * Per batch:
 *   claim (atomic, with an expiring lease) -> verify its pending leads with the EXISTING engine
 *   (central.createBulkJob: registry lookup/reuse, provider bulk job, registry saves) -> persist
 *   every lead's result in one transaction -> export batch_NNN_verified.csv to the job folder
 *   (atomic + verified) -> mark the batch completed.
 * A batch is never marked completed before its results are persisted AND its file is saved.
 * BULK_BATCH_CONCURRENCY (default 1) batches of one job may be in flight at once.
 *
 * Reliability:
 *  - State lives in SQLite; on startup recover() re-queues every active job, and a periodic sweep
 *    re-queues any active job that nobody is working on (e.g. after a crashed job loop).
 *  - A batch is claimed with one UPDATE ... RETURNING inside a write transaction, carrying this
 *    process's id and a lease expiry that is renewed while the batch is worked on. Another worker
 *    or process can take it over only after the lease has expired, so a batch is never processed
 *    by two workers at once, while different batches (and jobs) run in parallel.
 *  - Provider submission is a persisted state: 'submitting' is written before the upload and the
 *    provider job reference the moment it is accepted ('submitted'). A batch with a reference is
 *    re-attached, never re-submitted. An upload whose outcome is unknown (timeout, crash during
 *    the upload) is NOT re-sent automatically: the batch fails with 'submission_unconfirmed' and
 *    the user retries it after checking the provider (no surprise double charge).
 *  - Watching a submitted provider job survives provider outages: transient status-check errors
 *    (monitor_pending, 429, 5xx, timeouts) are retried with back-off for PROVIDER_MONITOR_MAX_MS and
 *    do not use up the batch's attempts. A provider job the provider itself reports as cancelled /
 *    failed / unknown fails the batch at once and is marked so that a USER retry submits it again.
 *  - Other transient failures (network, provider 429/5xx before submission, lost engine job) are
 *    retried with exponential back-off + jitter; registry outages have their own, longer budget;
 *    permanent ones (no credits, bad key) fail the batch and stop that job only (resumable).
 *  - Credits: the provider-reported usage of each provider job is added to its batch exactly once
 *    (in the same transaction that stores the results and clears the provider reference).
 *  - Registry synchronisation is separate: results are persisted here; their registry saves are
 *    tracked in registry_sync_queue and never hold up or repeat a verification.
 */
import { randomUUID } from 'node:crypto';
import { availableFlagsFor } from '../services/registryMapping.js';
import { normalizeEmail } from './importer.js';
import { classifyProviderError, classifySqliteError, backoffDelay, jitter, redact, monitoringMessage } from '../errors.js';

const DEFAULTS = {
  pollMs: 3_000,
  maxConcurrentJobs: 3,
  batchConcurrency: 1,
  leaseMs: 120_000,
  verifyAttempts: 3,
  verifyBackoffMs: [10_000, 30_000, 90_000],
  registryAttempts: 6, // registry lookup unavailable before submission: ~8 min of back-off in total
  registryBackoffMs: 15_000,
  registryMaxBackoffMs: 5 * 60_000,
  exportAttempts: 3,
  exportBackoffMs: [1_000, 3_000, 9_000],
  monitorMaxMs: 6 * 60 * 60_000, // no successful status check for this long -> batch fails (resumable)
  monitorMaxBackoffMs: 60_000,
  sweepMs: 60_000,
};

// Engine / runner failures that waiting can fix (provider categories come from classifyProviderError).
const QUEUE_CODES = new Set(['job_not_found']);

/**
 * Which kind of failure this is, and whether retrying automatically can help.
 * kind: storage | database | queue | network | registry | provider | provider_monitoring | verification
 */
export function classifyError(err) {
  const code = err?.code;
  const sql = classifySqliteError(err);
  if (sql) return { kind: sql.kind, transient: sql.transient, category: sql.name, retryAfterMs: null };
  if (code === 'export_verify_failed' || code === 'export_row_mismatch' || ['ENOSPC', 'EACCES', 'EPERM', 'EIO', 'EROFS', 'EMFILE'].includes(code)) {
    return { kind: 'storage', transient: true, category: code, retryAfterMs: null };
  }
  if (QUEUE_CODES.has(code)) return { kind: 'queue', transient: true, category: 'engine_job_lost', retryAfterMs: null };
  if (code === 'provider_not_configured') return { kind: 'provider', transient: false, category: 'not_configured', retryAfterMs: null };
  const c = classifyProviderError(err);
  if (c.category === 'registry') return { kind: 'registry', transient: true, category: code, retryAfterMs: c.retryAfterMs };
  if (c.category === 'monitor_timeout') return { kind: 'provider_monitoring', transient: false, category: c.category, retryAfterMs: null };
  if (c.category === 'network' || c.category === 'timeout') return { kind: 'network', transient: true, category: c.category, retryAfterMs: c.retryAfterMs };
  if (c.category === 'permanent') {
    if (err?.status >= 400 && err?.status < 500) return { kind: 'provider', transient: false, category: 'permanent', retryAfterMs: null };
    return { kind: 'verification', transient: false, category: 'permanent', retryAfterMs: null };
  }
  return { kind: 'provider', transient: c.transient, category: c.category, retryAfterMs: c.retryAfterMs };
}

const humanKind = {
  storage: 'Saving the results failed',
  database: 'The job database reported an error',
  queue: 'The verification task was lost',
  network: 'A network error occurred',
  registry: 'The email registry could not be checked',
  provider: 'The verification provider returned an error',
  provider_monitoring: 'The verification provider could not be reached for status updates',
  verification: 'Verification failed',
};

/** Provider job states after which the SAME provider job can never deliver results (user retry re-submits). */
const DEAD_PROVIDER_JOB = { provider_job_failed: 'provider_failed', invalid_job: 'provider_lost' };

export function createBulkRunner({ db, jobs, central, providers, exporter, options = {}, logger = console }) {
  const T = { ...DEFAULTS, ...options };
  const instanceId = randomUUID();
  const queue = [];
  const running = new Map(); // jobId -> Promise (jobs being processed by this process)
  const live = new Map(); // batchId -> { processed, stage, monitor, progressAt }
  const timers = new Set(); // delayed re-checks
  const metrics = {
    startedAt: new Date().toISOString(), recoveredJobs: 0, crashes: 0, batchesCompleted: 0, batchesFailed: 0,
    transientRetries: 0, monitorErrors: 0, sqliteBusy: 0, lastRecoveryAt: null, lastCrashAt: null,
  };
  let sweepTimer = null;
  let stopped = false;
  const now = () => new Date().toISOString();
  const leaseUntil = () => new Date(Date.now() + T.leaseMs).toISOString();
  const workers = Math.max(1, T.batchConcurrency | 0);

  /** Structured log line: one JSON object per event, never credentials. */
  function log(level, event, fields = {}) {
    const line = JSON.stringify({ ts: now(), level, event, ...fields });
    logger[level]?.(`[bulk] ${redact(line)}`);
  }

  const getJob = (id) => db.get('SELECT * FROM bulk_verification_jobs WHERE id = ?', id);
  const getBatch = (id) => db.get('SELECT * FROM bulk_verification_batches WHERE id = ?', id);
  const batchFields = (job, batch) => ({ job_id: job.id, batch_id: batch.id, batch_number: batch.batch_number, provider_job_ref: batch.provider_job_ref ?? null });

  /** Sleep that wakes early when the job is cancelled / paused or the runner stops. */
  async function wait(ms, jobId, { wakeOnPause = false } = {}) {
    const end = Date.now() + ms;
    while (!stopped && Date.now() < end) {
      if (jobId) {
        const j = getJob(jobId);
        if (j?.cancel_requested || (wakeOnPause && j?.pause_requested)) return;
      }
      await new Promise((r) => setTimeout(r, Math.min(250, end - Date.now())));
    }
  }

  function enqueue(jobId) {
    if (stopped || running.has(jobId) || queue.includes(jobId)) return;
    queue.push(jobId);
    pump();
  }

  function pump() {
    while (!stopped && running.size < T.maxConcurrentJobs && queue.length) {
      const id = queue.shift();
      const p = runJob(id)
        .catch((err) => {
          // A crashed job loop must not leave the job "processing" with nobody working on it.
          metrics.crashes += 1;
          metrics.lastCrashAt = now();
          if (classifySqliteError(err)?.transient) metrics.sqliteBusy += 1;
          log('error', 'job_loop_crashed', { job_id: id, error: err.message, sqlite: classifySqliteError(err)?.name ?? null });
          recheckLater(id, T.leaseMs);
        })
        .finally(() => {
          running.delete(id); // the concurrency slot is always released
          pump();
        });
      running.set(id, p);
    }
  }

  // ---------------------------------------------------------------- job loop

  /** Batches of this job whose lease is still valid (being worked on here or by another process). */
  const liveLeases = (jobId) =>
    db.get(
      "SELECT COUNT(*) n FROM bulk_verification_batches WHERE job_id = ? AND status IN ('processing','saving') AND lease_expires_at IS NOT NULL AND lease_expires_at >= ?",
      jobId, now(),
    ).n;

  /** Look at the job again later (e.g. another process holds the lease of its last batch). */
  function recheckLater(jobId, ms = T.leaseMs) {
    if (stopped) return;
    const t = setTimeout(() => {
      timers.delete(t);
      enqueue(jobId);
    }, ms);
    t.unref?.();
    timers.add(t);
  }

  /**
   * Atomically claim this job's next batch that needs work: pending / retrying, or left
   * processing / saving by a worker whose lease has expired (crash, restart). Returns the batch
   * row, or undefined if every remaining batch is leased by a live worker.
   */
  function claimNext(jobId) {
    const t = now();
    return db.tx(() =>
      db.get(
        `UPDATE bulk_verification_batches
            SET status = 'processing', lease_owner = ?, lease_expires_at = ?, attempt_count = attempt_count + 1,
                started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE id = (
            SELECT id FROM bulk_verification_batches
             WHERE job_id = ?
               AND (status IN ('pending','retrying')
                    OR (status IN ('processing','saving') AND (lease_expires_at IS NULL OR lease_expires_at < ?)))
             ORDER BY batch_number LIMIT 1)
          RETURNING *`,
        instanceId, leaseUntil(), t, t, jobId, t,
      ),
    );
  }

  async function runJob(jobId) {
    // Up to `workers` batches of this job in flight; other jobs have their own loops.
    await Promise.all(Array.from({ length: workers }, () => worker(jobId)));
    if (!stopped) await settle(jobId);
  }

  /** One batch at a time: claim, process, repeat until nothing is claimable or the job stops. */
  async function worker(jobId) {
    for (;;) {
      if (stopped) return;
      const job = getJob(jobId);
      if (!job) return;
      if (job.cancel_requested || job.status === 'cancelling' || job.pause_requested || job.status === 'pausing') return;
      if (!['queued', 'processing'].includes(job.status)) return; // draft / paused / failed / finished
      if (job.status === 'queued') {
        db.run(
          "UPDATE bulk_verification_jobs SET status = 'processing', started_at = COALESCE(started_at, ?), completed_at = NULL, updated_at = ? WHERE id = ? AND status = 'queued'",
          now(), now(), jobId,
        );
      }
      const batch = claimNext(jobId);
      if (!batch) return;
      const ok = await processBatch(getJob(jobId), batch);
      if (!ok) return; // batch failed / released: this job stops here (resumable); others are unaffected
    }
  }

  /** After this job's workers stopped: apply pause / cancel / completion once no batch is in flight. */
  async function settle(jobId) {
    const job = getJob(jobId);
    if (!job) return;
    const held = liveLeases(jobId);
    if (job.cancel_requested || job.status === 'cancelling') {
      if (held) return recheckLater(jobId); // another worker finishes its batch first
      return finalizeCancel(jobId);
    }
    if (job.pause_requested || job.status === 'pausing') {
      if (held) return recheckLater(jobId);
      db.run("UPDATE bulk_verification_jobs SET status = 'paused', pause_requested = 0, updated_at = ? WHERE id = ? AND status IN ('pausing','queued','processing')", now(), jobId);
      log('info', 'job_paused', { job_id: jobId });
      return;
    }
    if (!['queued', 'processing'].includes(job.status)) return;
    const open = db.get(
      "SELECT COUNT(*) n FROM bulk_verification_batches WHERE job_id = ? AND status IN ('pending','retrying','processing','saving')",
      jobId,
    ).n;
    if (open === 0) return finalizeJob(jobId);
    // Remaining batches are leased by another process (or became claimable meanwhile): look again.
    return recheckLater(jobId, held ? T.leaseMs : T.pollMs);
  }

  /** Keep this worker's lease alive while it works on a batch. */
  function heartbeat(batchId) {
    const t = setInterval(() => {
      try {
        db.run('UPDATE bulk_verification_batches SET lease_expires_at = ? WHERE id = ? AND lease_owner = ?', leaseUntil(), batchId, instanceId);
      } catch (err) {
        if (classifySqliteError(err)?.transient) metrics.sqliteBusy += 1;
        log('warn', 'lease_renewal_failed', { batch_id: batchId, error: err.message });
      }
    }, Math.max(1_000, Math.floor(T.leaseMs / 3)));
    t.unref?.();
    return () => clearInterval(t);
  }

  /**
   * Hand a batch back without failing it (pause / cancel requested while it was waiting to retry).
   * Its persisted state (provider reference, completed leads) is kept, so a resume continues it —
   * re-attaching to its provider job if it has one.
   */
  function releaseBatch(batch) {
    db.run(
      "UPDATE bulk_verification_batches SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_owner = ?",
      now(), batch.id, instanceId,
    );
    return false;
  }

  async function processBatch(job, batch) {
    const stopHeartbeat = heartbeat(batch.id);
    try {
      return await processBatchLeased(job, batch);
    } finally {
      stopHeartbeat();
      live.delete(batch.id);
    }
  }

  async function processBatchLeased(job, batch) {
    const started = Date.now();
    const base = batchFields(job, batch);
    log('info', 'batch_started', { ...base, attempt: batch.attempt_count, total_batches: job.total_batches });

    // 1-2. Verify pending leads (with retries for transient failures) and persist results.
    let failures = 0; // provider / network / engine failures
    let registryFailures = 0; // registry unavailable before a submission (own, longer budget)
    let rounds = 0;
    for (;;) {
      const pending = db.all("SELECT * FROM bulk_verification_job_leads WHERE batch_id = ? AND processing_status = 'pending' ORDER BY original_row_number", batch.id);
      if (!pending.length) break;
      rounds += 1;
      try {
        // Leads a re-attached provider job did not contain may stay pending for one more round, never forever.
        await verifyLeads(job, getBatch(batch.id), pending, { allowRetryable: rounds <= T.verifyAttempts });
        continue;
      } catch (err) {
        // Shutting down: leave the batch as it is; recover() picks it up on the next start.
        if (stopped) return false;
        if (err.code === 'batch_released') return releaseBatch(batch);
        const { kind, transient, category, retryAfterMs } = classifyError(err);
        const isRegistry = kind === 'registry';
        const n = isRegistry ? ++registryFailures : ++failures;
        const limit = isRegistry ? T.registryAttempts : T.verifyAttempts;
        const msg = `${humanKind[kind]}: ${err.message}`.slice(0, 500);
        const cur = getBatch(batch.id);
        log(transient && n < limit ? 'warn' : 'error', 'batch_attempt_failed', {
          ...base, provider_job_ref: cur?.provider_job_ref ?? null, attempt: n, max_attempts: limit, error_kind: kind, error_category: category,
          transient, code: err.code ?? null, http_status: err.httpStatus ?? err.status ?? null, error: err.message,
        });
        db.run('UPDATE bulk_verification_batches SET error_kind = ?, error_message = ?, updated_at = ? WHERE id = ?', kind, msg, now(), batch.id);
        if (!transient || n >= limit) {
          // The provider job can never deliver results: mark it so that a USER retry submits again.
          const dead = DEAD_PROVIDER_JOB[classifyProviderError(err).category];
          if (dead && cur?.provider_job_ref) {
            db.run('UPDATE bulk_verification_batches SET submission_state = ?, updated_at = ? WHERE id = ?', dead, now(), batch.id);
          }
          return failBatch(job, batch, kind, msg);
        }
        metrics.transientRetries += 1;
        const delay = isRegistry
          ? backoffDelay(n, { baseMs: T.registryBackoffMs, maxMs: T.registryMaxBackoffMs, retryAfterMs })
          : Math.max(jitter(T.verifyBackoffMs[Math.min(n - 1, T.verifyBackoffMs.length - 1)]), retryAfterMs || 0);
        await wait(delay, job.id, { wakeOnPause: true });
        if (stopped) return false;
        const j = getJob(job.id);
        // Pause: always safe to hand the batch back (a provider job reference is re-attached on resume).
        // Cancel: hand it back only if nothing is running at the provider for it (no paid work is dropped).
        if (j?.pause_requested || (j?.cancel_requested && !getBatch(batch.id)?.provider_job_ref)) return releaseBatch(batch);
      }
    }
    jobs.refreshCounters(job.id);

    // 3. Save the batch file. Never mark the batch complete unless the file was written and verified.
    db.run("UPDATE bulk_verification_batches SET status = 'saving', updated_at = ? WHERE id = ?", now(), batch.id);
    let fileId = null;
    for (let i = 1; i <= T.exportAttempts; i++) {
      try {
        fileId = await exporter.exportBatch(getJob(job.id), getBatch(batch.id));
        break;
      } catch (err) {
        if (stopped) return false; // stays 'saving'; recovery re-exports (results are already persisted)
        log('warn', 'batch_export_failed', { ...base, attempt: i, error: err.message, code: err.code ?? null });
        if (i === T.exportAttempts) {
          return failBatch(job, batch, 'storage', `Saving the results file failed: ${err.message}`.slice(0, 500));
        }
        await wait(jitter(T.exportBackoffMs[Math.min(i - 1, T.exportBackoffMs.length - 1)]));
      }
    }

    // 4. Completed.
    const t = now();
    const done = db.run(
      `UPDATE bulk_verification_batches SET status = 'completed', output_file_id = ?, error_kind = NULL, error_message = NULL, lease_owner = NULL,
         lease_expires_at = NULL, completed_at = ?, duration_ms = COALESCE(duration_ms, 0) + ?, updated_at = ? WHERE id = ? AND lease_owner = ?`,
      fileId, t, Date.now() - started, t, batch.id, instanceId,
    );
    if (done.changes !== 1) log('warn', 'batch_lease_lost', { ...base });
    jobs.refreshCounters(job.id);
    metrics.batchesCompleted += 1;
    log('info', 'batch_completed', { ...base, duration_ms: Date.now() - started });
    return true;
  }

  function failBatch(job, batch, kind, message) {
    const t = now();
    db.tx(() => {
      db.run(
        "UPDATE bulk_verification_batches SET status = 'failed', error_kind = ?, error_message = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?",
        kind, message, t, batch.id,
      );
      db.run(
        "UPDATE bulk_verification_jobs SET status = 'failed', error_message = ?, pause_requested = 0, updated_at = ? WHERE id = ? AND status NOT IN ('cancelling','cancelled')",
        `Batch ${batch.batch_number} failed. ${message}`.slice(0, 600), t, job.id,
      );
    });
    jobs.refreshCounters(job.id);
    metrics.batchesFailed += 1;
    log('error', 'batch_failed', { ...batchFields(job, batch), error_kind: kind, error: message });
    // A cancel requested meanwhile is completed by settle() once no other batch of the job is in flight.
    return false;
  }

  /** Run the pending leads through the existing verification engine and persist the results. */
  async function verifyLeads(job, batch, pending, { allowRetryable }) {
    const conf = JSON.parse(job.configuration_json);
    if (conf.mode === 'live' && !providers.isConfigured(conf.provider)) {
      throw Object.assign(new Error(`${conf.provider} is no longer configured on the server.`), { status: 409, code: 'provider_not_configured' });
    }
    const rows = pending.map((l, i) => ({ id: String(i), email: l.email }));
    const isLive = conf.mode === 'live';
    const syncContext = { jobId: job.id, batchId: batch.id };
    const base = batchFields(job, batch);
    let engine;
    if (batch.provider_job_ref && isLive) {
      // Re-attach to the provider job this batch already submitted (e.g. before a restart).
      engine = await central.resumeBulkJob({ provider: conf.provider, rawId: batch.provider_job_ref, rows, source: 'csv_import', syncContext });
      log('info', 'provider_job_reattached', { ...base, provider: conf.provider });
    } else {
      if (isLive && batch.submission_state === 'submitting') {
        // A previous upload of this batch never got a confirmed provider job id (crash/timeout mid-upload).
        throw Object.assign(
          new Error(
            `The previous upload of this batch to ${conf.provider === 'neverbounce' ? 'NeverBounce' : 'MillionVerifier'} was interrupted before the provider confirmed it. ` +
              'It was not sent again automatically to avoid paying twice. Check the provider dashboard, then retry this batch.',
          ),
          { code: 'submission_unconfirmed', status: 502 },
        );
      }
      // The batch id in the name lets the upload be identified in the provider's dashboard.
      const filename = `${job.job_name}_batch_${String(batch.batch_number).padStart(3, '0')}_${batch.id.slice(0, 8)}.csv`.slice(0, 120);
      if (isLive) db.run("UPDATE bulk_verification_batches SET submission_state = 'submitting', submitted_at = ?, updated_at = ? WHERE id = ?", now(), now(), batch.id);
      const submitStarted = Date.now();
      try {
        engine = await central.createBulkJob(rows, filename, conf.mode, {
          source: 'csv_import',
          provider: conf.provider,
          syncContext,
          // Persist the provider's job id the moment it exists, before anything else can fail.
          onSubmitted: (ref) =>
            db.run("UPDATE bulk_verification_batches SET provider_job_ref = ?, submission_state = 'submitted', updated_at = ? WHERE id = ?", String(ref), now(), batch.id),
        });
      } catch (err) {
        // Definitely not submitted: safe to try again later. Unconfirmed: keep 'submitting' (see header).
        if (isLive && err.code !== 'submission_unconfirmed') {
          db.run("UPDATE bulk_verification_batches SET submission_state = NULL, updated_at = ? WHERE id = ? AND provider_job_ref IS NULL", now(), batch.id);
        }
        throw err;
      }
      log('info', 'provider_job_submitted', { ...base, provider_job_ref: engine.providerJobRef ?? null, provider: engine.provider ?? conf.provider, emails: rows.length, to_verify: engine.toVerify ?? null, reused: engine.reused ?? null, duration_ms: Date.now() - submitStarted });
    }
    const ref = engine.providerJobRef ?? null;
    db.run(
      `UPDATE bulk_verification_batches SET engine_job_id = ?, provider_job_ref = COALESCE(?, provider_job_ref), provider = ?,
         submission_state = CASE WHEN COALESCE(?, provider_job_ref) IS NOT NULL THEN 'submitted' ELSE NULL END, updated_at = ? WHERE id = ?`,
      engine.jobId, ref, engine.provider ?? conf.provider, ref, now(), batch.id,
    );
    const providerRef = ref ?? batch.provider_job_ref ?? null;

    // Poll the engine until it finishes. Transient status-check failures never fail the batch quickly.
    live.set(batch.id, { processed: 0, stage: 'queued', monitor: null, progressAt: now() });
    let lastOk = Date.now();
    let monitorErrors = 0;
    let lastProcessed = -1;
    for (;;) {
      if (stopped) throw Object.assign(new Error('The server is shutting down.'), { code: 'job_not_found' });
      let s;
      const checkStarted = Date.now();
      try {
        s = await central.bulkStatus(engine.jobId);
      } catch (err) {
        if (err.code === 'job_not_found') throw err; // the engine's in-memory job is gone: re-attach
        const c = classifyProviderError(err);
        if (!c.transient) throw err;
        monitorErrors += 1;
        metrics.monitorErrors += 1;
        const monitor = { failing: true, errors: monitorErrors, category: c.category, lastError: monitoringMessage(err.message), lastErrorCode: err.code ?? null, since: new Date(lastOk).toISOString(), lastErrorAt: now() };
        live.set(batch.id, { ...(live.get(batch.id) || {}), monitor });
        log('warn', 'provider_monitor_error', { ...base, provider_job_ref: providerRef, provider: conf.provider, attempt: monitorErrors, error_category: c.category, code: err.code ?? null, http_status: err.httpStatus ?? err.status ?? null, duration_ms: Date.now() - checkStarted });
        if (Date.now() - lastOk > T.monitorMaxMs) {
          throw Object.assign(
            new Error(`No status update from the provider for ${Math.round((Date.now() - lastOk) / 60_000)} minutes (${monitoringMessage(err.message)}). The provider job was not submitted again; Retry re-attaches to it.`),
            { code: 'monitor_timeout', status: 504 },
          );
        }
        if (getJob(job.id)?.pause_requested) throw Object.assign(new Error('Paused while the provider was unreachable.'), { code: 'batch_released' });
        await wait(backoffDelay(monitorErrors, { baseMs: T.pollMs, maxMs: T.monitorMaxBackoffMs, retryAfterMs: c.retryAfterMs }));
        continue;
      }
      lastOk = Date.now();
      monitorErrors = 0;
      const processed = Math.min(pending.length, s.processed ?? Math.round(((s.percent || 0) / 100) * pending.length));
      const prev = live.get(batch.id) || {};
      live.set(batch.id, { processed, stage: s.stage, monitor: s.monitor?.failing ? s.monitor : null, progressAt: processed !== lastProcessed ? now() : prev.progressAt });
      lastProcessed = processed;
      if (s.stage === 'failed') {
        // The engine's verdict, with its error code (provider_job_failed / _paused, monitor_timeout, auth_failure, ...).
        throw Object.assign(new Error(s.failureReason || 'The provider reported that the verification job failed.'), {
          code: s.failureCode || 'provider_job_failed',
          status: s.failureStatus ?? 502,
        });
      }
      if (s.stage === 'complete') break;
      await wait(T.pollMs);
    }
    const out = await central.bulkResults(engine.jobId);
    persistResults(job, batch, pending, out.results || [], conf, Number(out.creditsUsed) || 0, { allowRetryable });
  }

  function persistResults(job, batch, pending, results, conf, creditsUsed, { allowRetryable }) {
    const byEmail = new Map(results.map((r) => [normalizeEmail(r.email), r]));
    const t = now();
    let completed = 0;
    let failed = 0;
    let deferred = 0;
    db.tx(() => {
      for (const lead of pending) {
        const r = byEmail.get(lead.normalized_email);
        if (r?.retryable && allowRetryable) {
          deferred += 1; // not part of the re-attached provider job: verified in the next round
          continue;
        }
        // The engine reports emails it could not finish as result "unknown" with a note.
        const unfinished = !r || (r.note && r.result === 'unknown' && !r.cached);
        if (unfinished) {
          failed += 1;
          db.run(
            "UPDATE bulk_verification_job_leads SET processing_status = 'failed', error_message = ?, updated_at = ? WHERE id = ?",
            (r?.note || 'No result was returned for this email.').slice(0, 300), t, lead.id,
          );
          continue;
        }
        completed += 1;
        const provider = r.provider || conf.provider;
        const result = {
          result: r.result,
          flags: r.flags || [],
          availableFlags: availableFlagsFor(provider),
          suggestedCorrection: r.suggestedCorrection || '',
          provider,
          cached: Boolean(r.cached),
          note: r.note || null,
          mode: conf.mode,
        };
        db.run(
          `UPDATE bulk_verification_job_leads SET processing_status = 'completed', verification_status = ?, verification_result_json = ?,
             verified_at = ?, error_message = NULL, updated_at = ? WHERE id = ? AND processing_status = 'pending'`,
          r.result, JSON.stringify(result), r.verifiedAt || t, t, lead.id,
        );
      }
      // Same transaction as the results: this provider job's credits are counted exactly once, and the
      // cleared reference means it is never re-attached (or paid for) again.
      db.run(
        'UPDATE bulk_verification_batches SET credits_used = credits_used + ?, provider_job_ref = NULL, engine_job_id = NULL, submission_state = NULL, updated_at = ? WHERE id = ?',
        creditsUsed, t, batch.id,
      );
    });
    log('info', 'batch_results_persisted', { ...batchFields(job, batch), completed, failed, deferred, credits_used: creditsUsed });
  }

  // ---------------------------------------------------------------- finishing

  async function exportFinal(job) {
    for (let i = 1; i <= T.exportAttempts; i++) {
      try {
        await exporter.exportAllResults(job);
        await exporter.exportVerifiedOnly(job);
        await exporter.exportSummary(job);
        return null;
      } catch (err) {
        log('warn', 'final_export_failed', { job_id: job.id, attempt: i, error: err.message });
        if (i === T.exportAttempts) return err;
        await wait(jitter(T.exportBackoffMs[Math.min(i - 1, T.exportBackoffMs.length - 1)]));
      }
    }
    return null;
  }

  async function finalizeJob(jobId) {
    jobs.refreshCounters(jobId);
    const job = getJob(jobId);
    // Never report success with results that are not persisted: every eligible lead must be settled.
    const unsettled = db.get(
      "SELECT COUNT(*) n FROM bulk_verification_job_leads WHERE job_id = ? AND eligibility = 'eligible' AND processing_status = 'pending'",
      jobId,
    ).n;
    if (unsettled > 0) {
      // e.g. one batch failed and another batch was retried on its own: the job is not complete.
      const failedBatches = db.all("SELECT batch_number FROM bulk_verification_batches WHERE job_id = ? AND status = 'failed' ORDER BY batch_number", jobId).map((b) => b.batch_number);
      log('error', 'job_finalize_refused', { job_id: jobId, pending_leads: unsettled, failed_batches: failedBatches });
      db.run(
        "UPDATE bulk_verification_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ? AND status IN ('queued','processing','pausing')",
        `${failedBatches.length ? `Batch ${failedBatches.join(', ')} did not complete. ` : ''}${unsettled} record(s) have no saved result yet. Resume the job to verify them; completed records are kept.`,
        now(), jobId,
      );
      return;
    }
    const final = job.failed_count > 0 ? 'completed_with_errors' : 'completed';
    const completedAt = now();
    // The summary is generated with the final values; the status flips only once it is saved.
    const err = await exportFinal({ ...job, status: final, completed_at: completedAt });
    if (err) {
      db.run(
        "UPDATE bulk_verification_jobs SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?",
        `All batches finished, but saving the final summary failed: ${err.message}`.slice(0, 600), now(), jobId,
      );
      return;
    }
    // A pause requested during the final export simply finds the job finished. A cancel requested
    // meanwhile is left to settle()/the sweep, which records the job as cancelled (results are kept).
    db.run(
      "UPDATE bulk_verification_jobs SET status = ?, completed_at = ?, progress_percentage = 100, pause_requested = 0, updated_at = ? WHERE id = ? AND status IN ('queued','processing','pausing')",
      final, completedAt, now(), jobId,
    );
    log('info', 'job_finished', { job_id: jobId, status: final, verified: job.verified_count, failed: job.failed_count, credits_used: job.credits_used });
  }

  /** Cancel what has not started; keep every completed result and saved file. */
  async function finalizeCancel(jobId) {
    const t = now();
    db.run(
      "UPDATE bulk_verification_batches SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE job_id = ? AND status IN ('pending','retrying','failed','processing','saving')",
      t, jobId,
    );
    jobs.refreshCounters(jobId);
    const job = getJob(jobId);
    // Save the partial results + summary first, so the files exist once the job reads "cancelled".
    if (job.verified_count > 0 || job.failed_count > 0) {
      const err = await exportFinal({ ...job, status: 'cancelled', completed_at: t });
      if (err) log('warn', 'cancel_summary_failed', { job_id: jobId, error: err.message });
    }
    db.run(
      "UPDATE bulk_verification_jobs SET status = 'cancelled', cancel_requested = 0, pause_requested = 0, completed_at = ?, updated_at = ? WHERE id = ?",
      t, now(), jobId,
    );
    log('info', 'job_cancelled', { job_id: jobId });
  }

  // ---------------------------------------------------------------- recovery

  const activeJobs = () => db.all("SELECT id, status FROM bulk_verification_jobs WHERE status IN ('queued','processing','pausing','cancelling') ORDER BY created_at");

  /** Periodic safety net: any active job nobody is working on (in this process) is queued again. */
  function sweep() {
    if (stopped) return;
    try {
      for (const j of activeJobs()) {
        if (!running.has(j.id) && !queue.includes(j.id)) enqueue(j.id);
      }
    } catch (err) {
      log('warn', 'sweep_failed', { error: err.message, sqlite: classifySqliteError(err)?.name ?? null });
    }
  }

  /** After a (re)start: resume every job that was active when the process stopped. */
  function recover() {
    const active = activeJobs();
    for (const j of active) {
      const inFlight = db.all(
        "SELECT id, batch_number, status, provider_job_ref, submission_state FROM bulk_verification_batches WHERE job_id = ? AND status IN ('processing','saving') AND IFNULL(lease_owner,'') != ?",
        j.id, instanceId,
      );
      log('info', 'job_recovering', {
        job_id: j.id,
        status: j.status,
        in_flight: inFlight.map((b) => ({
          batch_id: b.id,
          batch_number: b.batch_number,
          was: b.status,
          provider_job_ref: b.provider_job_ref ?? null,
          action: b.provider_job_ref ? 'reattach' : b.submission_state === 'submitting' ? 'hold_unconfirmed_upload' : b.status === 'saving' ? 're-export' : 'resume',
        })),
      });
      enqueue(j.id);
    }
    metrics.recoveredJobs += active.length;
    metrics.lastRecoveryAt = now();
    if (!sweepTimer && T.sweepMs > 0) {
      sweepTimer = setInterval(sweep, T.sweepMs);
      sweepTimer.unref?.();
    }
    return active.length;
  }

  return {
    instanceId,
    enqueue,
    recover,
    finalizeCancel,
    sweep,
    /** Being processed here, or a batch of it is leased by a live worker (any process). */
    isActive: (jobId) => running.has(jobId) || liveLeases(jobId) > 0,
    /** Jobs this process is running right now. */
    runningJobs: () => [...running.keys()],
    /** Map(batchId -> { processed, stage, monitor, progressAt }) for batches being verified right now. */
    liveProgress: () => live,
    /** Operational counters (diagnostics endpoint). */
    stats: () => ({
      instanceId, maxConcurrentJobs: T.maxConcurrentJobs, batchConcurrency: workers, running: running.size, queued: queue.length,
      runningJobs: [...running.keys()], ...metrics,
    }),
    /** Resolves when no job is running or queued (tests). */
    async idle() {
      while (running.size || queue.length) await Promise.all([...running.values()]);
    },
    /** Stop scheduling; running loops exit at their next check (state stays resumable in the DB). */
    async stop() {
      stopped = true;
      queue.length = 0;
      clearInterval(sweepTimer);
      sweepTimer = null;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      await Promise.allSettled([...running.values()]);
      // Hand our unfinished batches back right away (no need to wait for the lease to expire).
      try {
        db.run("UPDATE bulk_verification_batches SET lease_expires_at = NULL WHERE lease_owner = ? AND status IN ('processing','saving')", instanceId);
      } catch {
        /* database already closed */
      }
    },
  };
}
