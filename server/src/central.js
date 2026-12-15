/**
 * Email-first verification on top of the existing provider service, using the Laravel
 * Email Registry API as the shared store of results.
 *
 *   1. Normalize + de-duplicate.
 *   2. POST /email-verifications/lookup BEFORE any provider call.
 *   3. Reuse usable records (status=completed with a result, not older than maxAgeDays): 0 credits.
 *   4. Verify only the rest with the active provider (MillionVerifier / NeverBounce) — the
 *      verification engine stays in this app.
 *   5. Save every new result with POST /email-verifications (an upsert: no duplicate rows).
 *
 * Registry unavailable:
 *   fallback = 'block'    (default) the request fails with 503 registry_unavailable and nothing is
 *                         sent to a paid provider (a lookup failure is never reported as a result).
 *   fallback = 'provider' verification continues without the registry; the response says
 *                         registry.lookup = 'unavailable' and results are queued for saving.
 *
 * Mock mode never reads or writes the registry, so simulated results can't pollute shared data.
 *
 * Bulk jobs are independent: a job never waits for, shares, or is blocked by another job, even
 * when both contain the same email (each job sends its own emails to the provider and gets its
 * own results and credit usage). The only things shared are completed results (the registry and
 * this process's recent results, reused at job creation like any registry hit) and provider rate
 * limits. Concurrent SINGLE checks of the same email share one provider call (a request, not a job).
 */
import { randomUUID, createHash } from 'node:crypto';
import { ApiError, unconfirmedSubmission, classifyProviderError, backoffDelay, monitoringMessage } from './errors.js';
import { normalizeEmail, toRegistryPayload, fromRegistryRecord, isUsable, availableFlagsFor } from './services/registryMapping.js';
import { createSaveQueue } from './services/registrySaveQueue.js';
import { providerFailureCode } from './verification.js';

const POLL_PROVIDER_MS = 3_000;
const JOB_TTL_MS = 6 * 60 * 60_000;
const RECENT_TTL_MS = 60 * 60_000;
// Watching a submitted provider job: transient errors are retried (with back-off) for this long after
// the last successful status check before the job is reported as "monitoring timed out".
const MONITOR_MAX_MS = 6 * 60 * 60_000;
const MONITOR_MAX_BACKOFF_MS = 60_000;

const UNAVAILABLE_MSG =
  'The email registry could not be checked, so nothing was sent to the verification provider (no credits used). Please retry shortly.';

const log = (level, event, fields) => console[level]?.(`[central] ${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}`);

export function createCentralVerification({ service, store, options = {}, timing = {} }) {
  const T = { pollMs: POLL_PROVIDER_MS, monitorMaxMs: MONITOR_MAX_MS, monitorMaxBackoffMs: MONITOR_MAX_BACKOFF_MS, ...timing };
  const opts = { fallback: 'block', maxAgeDays: 0, saveRatePerMinute: 90, ...options };

  if (!store) {
    return {
      enabled: false, ...service, isCentralJob: () => false, registryStatus: () => null, attachJournal() {}, retryRegistrySync: () => 0, shutdown() {},
    };
  }

  const saver = createSaveQueue({ store, ratePerMinute: opts.saveRatePerMinute, ...(opts.saveQueue || {}) });
  const recent = new Map(); // normalized -> { payload, at }: verified in this process (covers unsaved results)
  const singles = new Map(); // normalized -> Promise of a running single verification
  const jobs = new Map();
  // Opt-in (dedupe: true) protection against the SAME submission being sent twice while it is still
  // running (legacy /api/verify/bulk double-submit). Never used to tie different jobs together.
  const fingerprints = new Map();

  function remember(payload) {
    recent.set(payload.email, { payload, at: Date.now() });
    if (recent.size > 50_000) {
      const cutoff = Date.now() - RECENT_TTL_MS;
      for (const [k, v] of recent) if (v.at < cutoff || recent.size > 40_000) recent.delete(k);
    }
  }

  /**
   * A payload we produced recently, as if it were a registry record. Also covers results verified
   * before a restart whose registry save is still queued (journal), so they are not paid for twice.
   */
  function recentRecord(norm) {
    const hit = recent.get(norm);
    if (hit && Date.now() - hit.at <= RECENT_TTL_MS) return { ...hit.payload, id: null, verified_at: new Date(hit.at).toISOString() };
    const unsent = saver.pendingPayload(norm);
    return unsent ? { ...unsent, id: null, verified_at: unsent.verified_at || new Date().toISOString() } : null;
  }

  /**
   * Usable records for these emails: this process's recent results first, then the registry.
   * Returns { usable: Map(norm -> record), invalid: Set(norm), checked: boolean, error }.
   * `invalid`: addresses the registry rejects as malformed — never sent to a paid provider.
   */
  async function findUsable(norms) {
    const usable = new Map();
    const invalid = new Set();
    const ask = [];
    for (const n of norms) {
      const r = recentRecord(n);
      if (r) usable.set(n, r);
      else ask.push(n);
    }
    if (!ask.length) return { usable, invalid, checked: true, error: null };
    try {
      const res = await store.lookup(ask);
      for (const [n, rec] of res.found) if (isUsable(rec, { maxAgeDays: opts.maxAgeDays })) usable.set(n, rec);
      for (const e of res.invalid || []) invalid.add(normalizeEmail(e));
      return { usable, invalid, checked: true, error: null };
    } catch (err) {
      if (opts.fallback !== 'provider' || err.code === 'registry_unauthorized') {
        // Never pay for a verification the registry might already hold, and never pretend.
        throw new ApiError(503, 'registry_unavailable', err.code === 'registry_unauthorized' ? err.message : UNAVAILABLE_MSG);
      }
      console.warn(`[central] registry lookup failed (${err.code}); continuing without it (EMAIL_REGISTRY_FALLBACK=provider)`);
      return { usable, invalid, checked: false, error: err.code };
    }
  }

  // ---------------------------------------------------------------- single

  function cachedResponse(record) {
    return { ...fromRegistryRecord(record), addressInfo: null, executionTime: 0, creditsUsed: 0, creditsRemaining: null, cached: true, stored: true };
  }

  async function verifySingle(email, requestedMode, { source = 'manual' } = {}) {
    const resolved = service.resolve(requestedMode);
    if (resolved.mode === 'mock') {
      const r = await service.verifySingle(email, requestedMode);
      return { ...r, cached: false, stored: false, registry: { lookup: 'skipped', saved: false, reason: 'mock_mode' } };
    }
    const norm = normalizeEmail(email);
    const running = singles.get(norm);
    if (running) {
      const r = await running; // same email already being verified by another request: share it
      return { ...r, creditsUsed: 0, cached: true, registry: { ...r.registry, lookup: 'shared' } };
    }
    const task = verifySingleUncached(email.trim(), norm, resolved, source);
    singles.set(norm, task);
    try {
      return await task;
    } finally {
      singles.delete(norm);
    }
  }

  async function verifySingleUncached(email, norm, { provider, mode, adapter }, source) {
    const { usable, invalid, checked } = await findUsable([norm]);
    if (invalid.has(norm)) throw new ApiError(400, 'invalid_email', 'That is not a valid email address.');
    const hit = usable.get(norm);
    if (hit) return { ...cachedResponse(hit), registry: { lookup: 'hit', saved: true, recordId: hit.id != null ? String(hit.id) : null } };

    const r = await adapter.verifySingle(email); // provider errors propagate (no automatic fallback)
    const payload = toRegistryPayload(r, { email, provider, source });
    remember(payload);
    let saved = false;
    let recordId = null;
    let saveError = null;
    try {
      const { record } = await saver.saveNow(payload);
      saved = true;
      recordId = record?.id != null ? String(record.id) : null;
    } catch (err) {
      // Credits were already spent: still return the result. Transient failures are retried in the background.
      saveError = err.code;
      console.warn(`[central] result not saved yet (${err.code})`);
    }
    return {
      provider,
      mode,
      ...r,
      cached: false,
      stored: saved,
      registryId: recordId,
      registry: { lookup: checked ? 'miss' : 'unavailable', saved, recordId, ...(saveError ? { error: saveError } : {}) },
    };
  }

  // ---------------------------------------------------------------- bulk

  async function preview(emails, requestedMode) {
    const norms = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
    if (service.resolve(requestedMode).mode === 'mock') {
      return { total: norms.length, reusable: 0, pendingElsewhere: 0, invalid: 0, toVerify: norms.length, registry: 'skipped' };
    }
    const { usable, invalid } = await findUsable(norms);
    let bad = 0;
    for (const n of norms) if (!usable.has(n) && invalid.has(n)) bad++;
    // pendingElsewhere is kept for API compatibility: jobs no longer wait for each other.
    return { total: norms.length, reusable: usable.size, pendingElsewhere: 0, invalid: bad, toVerify: norms.length - usable.size - bad };
  }

  /**
   * options.provider pins the provider (bulk verification jobs); default: the active provider.
   * The result includes providerJobRef (the provider's own job id, live only) so a caller that
   * persists it can re-attach with resumeBulkJob() after a restart instead of paying again.
   * options.onSubmitted(ref) runs synchronously the moment the provider accepts the upload, so the
   * caller can persist the reference before anything else can fail.
   * options.dedupe: return the still-running job for an identical submission (legacy endpoint only).
   * An upload the provider may have received without confirming it (timeout / dropped connection)
   * throws code 'submission_unconfirmed' and is never retried here.
   */
  async function createBulkJob(rows, filename, requestedMode, { source = 'csv_import', provider: pinned, dedupe = false, onSubmitted, syncContext = null } = {}) {
    const { provider, mode, adapter } = service.resolve(requestedMode, pinned);
    if (mode === 'mock') return service.createBulkJob(rows, filename, requestedMode, { provider, dedupe }); // sandbox: no registry

    const entries = [];
    const seen = new Set();
    for (const r of rows) {
      const normalized = normalizeEmail(r.email);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      entries.push({ email: r.email.trim(), normalized });
    }

    const fp = dedupe ? createHash('sha256').update(`${provider}|${mode}|`).update([...seen].sort().join('\n')).digest('hex') : null;
    const runningId = fp && fingerprints.get(fp);
    if (runningId && jobs.get(runningId) && !jobs.get(runningId).done) {
      const running = jobs.get(runningId);
      return { provider, mode, jobId: runningId, duplicate: true, providerJobRef: running.providerRawId, ...summary(running) };
    }

    const { usable, invalid, checked } = await findUsable([...seen]);
    const reuse = new Map();
    const malformed = new Set();
    const toProvider = [];
    for (const e of entries) {
      if (usable.has(e.normalized)) reuse.set(e.normalized, usable.get(e.normalized));
      else if (invalid.has(e.normalized)) malformed.add(e.normalized);
      else toProvider.push(e);
    }

    const job = {
      id: `cj_${randomUUID()}`,
      provider,
      mode,
      adapter,
      source,
      entries,
      reuse,
      malformed,
      toProvider,
      registryChecked: checked,
      providerRawId: null,
      providerStatus: null,
      providerResults: null,
      providerDone: toProvider.length === 0,
      creditsUsed: 0,
      creditsRemaining: null,
      save: { total: 0, saved: 0, failed: 0 },
      done: false,
      error: null,
      errorCode: null,
      errors: 0,
      monitor: null,
      lastOkAt: Date.now(),
      createdAt: Date.now(),
      fingerprint: fp,
      syncContext,
    };

    if (toProvider.length) {
      try {
        job.providerRawId = await adapter.createJob(toProvider.map((e, i) => ({ id: String(i), email: e.email })), filename);
      } catch (err) {
        throw err.requestSent === 'unknown' ? unconfirmedSubmission(provider, err) : err;
      }
      onSubmitted?.(job.providerRawId);
    }

    jobs.set(job.id, job);
    if (fp) fingerprints.set(fp, job.id);
    schedule(job, toProvider.length ? T.pollMs : 0);
    return { provider, mode, jobId: job.id, duplicate: false, providerJobRef: job.providerRawId, ...summary(job) };
  }

  /**
   * Re-attach to a live provider job created before this process started (the in-memory job is
   * gone after a restart, but the provider still holds the job and its results). The results are
   * fetched and saved to the registry exactly like a new job's, so nothing is paid for twice.
   * rows: the emails of that batch. Emails the registry already holds are reused (they may never
   * have been sent to that provider job); the rest are expected in the provider job's results.
   */
  async function resumeBulkJob({ provider, rawId, rows, source = 'csv_import', syncContext = null }) {
    const adapter = service.adapterFor(provider, 'live');
    if (!adapter) throw new ApiError(409, 'provider_not_configured', 'The provider for this job is no longer configured; it cannot be resumed.');

    const entries = [];
    const seen = new Set();
    for (const r of rows) {
      const normalized = normalizeEmail(r.email);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      entries.push({ email: r.email.trim(), normalized });
    }
    const fp = createHash('sha256').update(`${provider}|live|resume|${rawId}`).digest('hex');
    const runningId = fingerprints.get(fp);
    if (runningId && jobs.get(runningId) && !jobs.get(runningId).done) {
      return { provider, mode: 'live', jobId: runningId, duplicate: true, providerJobRef: String(rawId) };
    }

    // The provider already holds (and charged for) this job's results, so a registry outage must not
    // block re-attaching to it: without the lookup every email is expected from the provider, and an
    // email the provider did not return (it was probably reused from the registry at submission) is
    // reported as "retryable" so the caller verifies it again later instead of marking it failed.
    let lookup;
    try {
      lookup = await findUsable([...seen]);
    } catch (err) {
      log('warn', 'resume_without_registry_lookup', { provider, provider_job_ref: String(rawId), code: err.code });
      lookup = { usable: new Map(), checked: false };
    }
    const { usable, checked } = lookup;
    const reuse = new Map();
    const toProvider = [];
    for (const e of entries) {
      if (usable.has(e.normalized)) reuse.set(e.normalized, usable.get(e.normalized));
      else toProvider.push(e);
    }

    const job = {
      id: `cj_${randomUUID()}`,
      provider,
      mode: 'live',
      adapter,
      source,
      entries,
      reuse,
      malformed: new Set(),
      toProvider,
      registryChecked: checked,
      resumedWithoutLookup: !checked,
      providerRawId: String(rawId),
      providerStatus: null,
      providerResults: null,
      providerDone: toProvider.length === 0,
      creditsUsed: 0,
      creditsRemaining: null,
      save: { total: 0, saved: 0, failed: 0 },
      done: false,
      error: null,
      errorCode: null,
      errors: 0,
      monitor: null,
      lastOkAt: Date.now(),
      createdAt: Date.now(),
      fingerprint: fp,
      syncContext,
    };
    jobs.set(job.id, job);
    fingerprints.set(fp, job.id);
    schedule(job, 0);
    return { provider, mode: 'live', jobId: job.id, duplicate: false, providerJobRef: job.providerRawId };
  }

  function summary(job) {
    return {
      reused: job.reuse.size,
      pendingElsewhere: 0, // kept for API compatibility: jobs never wait for each other

      invalid: job.malformed.size,
      toVerify: job.toProvider.length,
      registryChecked: job.registryChecked,
    };
  }

  function schedule(job, ms) {
    job.timer = setTimeout(() => tick(job), ms);
  }

  /**
   * Watch the provider job. Only the provider's own verdict or a permanent error ends it:
   *  - transient errors (monitor_pending, 429, 5xx, timeouts, malformed replies) are retried with
   *    exponential back-off + jitter (Retry-After honoured) for up to T.monitorMaxMs after the last
   *    successful check; meanwhile the job stays in its stage and reports `monitor.failing`.
   *  - the provider job is NEVER re-submitted from here.
   */
  async function tick(job) {
    if (job.done) return;
    try {
      if (!job.providerDone) {
        const s = await job.adapter.jobStatus(job.providerRawId);
        job.providerStatus = s;
        job.lastOkAt = Date.now();
        if (job.monitor) log('info', 'provider_monitor_recovered', { job: job.id, provider: job.provider, provider_job_ref: job.providerRawId, errors: job.errors });
        job.monitor = null;
        if (s.stage === 'failed') {
          finish(job, s.failureReason || 'The verification provider reported that the job failed.', providerFailureCode(s.rawStatus));
          return;
        }
        if (s.stage === 'complete') {
          const { results, creditsUsed } = await job.adapter.jobResults(job.providerRawId);
          job.providerResults = new Map(results.map((r) => [normalizeEmail(r.email), r]));
          job.creditsUsed = creditsUsed;
          job.providerDone = true;
          persist(job);
        }
      }

      job.errors = 0;
      if (job.providerDone) {
        try {
          job.creditsRemaining = (await job.adapter.getCredits()).creditsRemaining;
        } catch {
          /* optional */
        }
        finish(job, null);
        return;
      }
    } catch (err) {
      job.errors += 1;
      const c = classifyProviderError(err);
      // 409 job_not_complete: the status said complete but results are not downloadable yet: keep waiting.
      const transient = c.transient || err.status === 409;
      const fields = {
        job: job.id, provider: job.provider, provider_job_ref: job.providerRawId, attempt: job.errors, category: c.category,
        code: err.code ?? null, http_status: err.httpStatus ?? err.status ?? null, since_last_ok_ms: Date.now() - job.lastOkAt,
      };
      if (!transient) {
        log('error', 'provider_monitor_failed', fields);
        finish(job, err.message, err.code || 'provider_error', err.status);
        return;
      }
      job.monitor = {
        failing: true,
        errors: job.errors,
        category: c.category,
        lastError: monitoringMessage(err.message),
        lastErrorCode: err.code ?? null,
        since: new Date(job.lastOkAt).toISOString(),
        lastErrorAt: new Date().toISOString(),
      };
      if (Date.now() - job.lastOkAt > T.monitorMaxMs) {
        log('error', 'provider_monitor_timeout', fields);
        finish(
          job,
          `Could not get the status of the provider job for ${Math.round((Date.now() - job.lastOkAt) / 60_000)} minutes (${monitoringMessage(err.message)}). ` +
            'The provider job was not submitted again; retry later to re-attach to it.',
          'monitor_timeout',
          504,
        );
        return;
      }
      log('warn', 'provider_monitor_error', fields);
      schedule(job, backoffDelay(job.errors, { baseMs: T.pollMs, maxMs: T.monitorMaxBackoffMs, retryAfterMs: c.retryAfterMs }));
      return;
    }
    schedule(job, T.pollMs);
  }

  /** Queue every provider result for saving (rate-limited, retried, durable; does not block the results). */
  function persist(job) {
    const flags = availableFlagsFor(job.provider);
    const list = [];
    for (const e of job.toProvider) {
      const r = job.providerResults.get(e.normalized);
      if (!r) continue;
      const payload = toRegistryPayload({ ...r, availableFlags: flags, creditsUsed: 1 }, { email: e.email, provider: job.provider, source: job.source });
      remember(payload);
      job.save.total += 1;
      list.push({
        payload,
        meta: { jobId: job.syncContext?.jobId ?? null, batchId: job.syncContext?.batchId ?? null, source: job.source },
        onDone: (ok) => {
          if (ok) job.save.saved += 1;
          else job.save.failed += 1;
        },
      });
    }
    saver.enqueueMany(list);
  }

  function finish(job, error, code = null, status = null) {
    job.done = true;
    job.error = error;
    job.errorCode = error ? code || 'provider_job_failed' : null;
    job.errorStatus = error ? status : null;
    clearTimeout(job.timer);
    if (job.fingerprint && fingerprints.get(job.fingerprint) === job.id) fingerprints.delete(job.fingerprint);
    for (const [id, j] of jobs) if (j.done && Date.now() - j.createdAt > JOB_TTL_MS) jobs.delete(id);
  }

  function countsFor(job) {
    const counts = { valid: 0, invalid: 0, disposable: 0, catchall: 0, unknown: 0 };
    for (const rec of job.reuse.values()) counts[fromRegistryRecord(rec).result] += 1;
    if (job.providerResults) {
      for (const r of job.providerResults.values()) counts[r.result] = (counts[r.result] || 0) + 1;
    } else if (job.providerStatus) {
      for (const k of Object.keys(counts)) counts[k] += job.providerStatus.counts?.[k] || 0;
    }
    counts.invalid += job.malformed.size;
    return counts;
  }

  function getJob(jobId) {
    const job = jobs.get(jobId);
    if (!job) throw new ApiError(404, 'job_not_found', 'Unknown job id (jobs are kept in memory and are lost when the server restarts).');
    return job;
  }

  function bulkStatus(jobId) {
    const job = getJob(jobId);
    const total = job.entries.length;
    const providerTotal = job.toProvider.length;
    const providerProcessed = job.providerDone ? providerTotal : Math.min(providerTotal, job.providerStatus?.processed || 0);
    const doneCount = job.reuse.size + job.malformed.size + providerProcessed;

    let stage;
    if (job.error) stage = 'failed';
    else if (job.done) stage = 'complete';
    else if (!job.providerDone) stage = job.providerStatus?.stage === 'complete' ? 'verifying' : job.providerStatus?.stage || 'uploading';
    else stage = 'verifying';

    return {
      provider: job.provider,
      mode: job.mode,
      jobId,
      rawStatus: job.providerStatus?.rawStatus || (providerTotal ? 'submitted' : 'registry'),
      stage,
      percent: job.done && !job.error ? 100 : total ? Math.min(99, Math.floor((doneCount / total) * 100)) : 0,
      total,
      processed: doneCount,
      billable: job.providerStatus?.billable || 0,
      counts: countsFor(job),
      failureReason: job.error,
      failureCode: job.errorCode,
      failureStatus: job.errorStatus ?? null,
      // Set while status checks of the provider job are failing transiently (the job itself is fine).
      monitor: job.monitor,
      registrySave: { ...job.save, pending: job.save.total - job.save.saved - job.save.failed },
      ...summary(job),
    };
  }

  function bulkResults(jobId) {
    const job = getJob(jobId);
    if (!job.done) throw new ApiError(409, 'job_not_complete', 'Job is not complete yet.');
    if (job.error) throw new ApiError(409, 'job_failed', job.error);

    const results = job.entries.map((e, i) => {
      const rec = job.reuse.get(e.normalized);
      if (rec) {
        const r = fromRegistryRecord(rec);
        return { id: String(i), email: e.email, result: r.result, flags: r.flags, suggestedCorrection: r.suggestedCorrection, cached: true, provider: r.provider, verifiedAt: r.verifiedAt };
      }
      if (job.malformed.has(e.normalized)) {
        return { id: String(i), email: e.email, result: 'invalid', flags: ['bad_syntax'], suggestedCorrection: '', cached: false, note: 'Invalid email format (not submitted)' };
      }
      const r = job.providerResults?.get(e.normalized);
      if (r) return { id: String(i), email: e.email, result: r.result, flags: r.flags, suggestedCorrection: r.suggestedCorrection, cached: false, provider: job.provider };
      // Re-attached without a registry lookup: this email was probably never part of the provider job.
      return job.resumedWithoutLookup
        ? { id: String(i), email: e.email, result: 'unknown', flags: [], suggestedCorrection: '', cached: false, note: 'Not part of the re-attached provider job', retryable: true }
        : { id: String(i), email: e.email, result: 'unknown', flags: [], suggestedCorrection: '', cached: false, note: 'Not returned by provider' };
    });

    return {
      provider: job.provider,
      mode: job.mode,
      jobId,
      results,
      creditsUsed: job.creditsUsed,
      creditsRemaining: job.creditsRemaining,
      registrySave: { ...job.save, pending: job.save.total - job.save.saved - job.save.failed },
      ...summary(job),
    };
  }

  return {
    enabled: true,
    resolve: service.resolve,
    credits: service.credits,
    resetMock: service.resetMock,
    verifySingle,
    preview,
    createBulkJob,
    resumeBulkJob,
    isCentralJob: (id) => String(id).startsWith('cj_'),
    bulkStatus: async (id) => (String(id).startsWith('cj_') ? bulkStatus(id) : service.bulkStatus(id)),
    bulkResults: async (id) => (String(id).startsWith('cj_') ? bulkResults(id) : service.bulkResults(id)),
    registryStatus: () => ({ saveQueue: saver.stats(), fallback: opts.fallback, maxAgeDays: opts.maxAgeDays }),
    /** Make registry synchronisation durable (bulk database journal) and reload unsent saves. */
    attachJournal: (journal) => saver.attachJournal(journal),
    /** Manual retry of saves given up on (dead letter), for one bulk job or all. Returns the number re-queued. */
    retryRegistrySync: (filter) => saver.retryFailed(filter),
    /** Tests: wait for queued saves. */
    savesIdle: () => saver.idle(),
    shutdown() {
      for (const j of jobs.values()) clearTimeout(j.timer);
      saver.stop();
    },
  };
}
