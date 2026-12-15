/**
 * Write-behind queue for POST /email-verifications (one request per email: the registry has no
 * batch save). Keeps bulk jobs within the registry's per-IP rate limit and leaves headroom for
 * interactive requests (lookups, the registry page).
 *
 * Provider verification never waits for this queue, and a registry problem never causes a provider
 * verification to be repeated: results are already persisted (bulk jobs) before/independently of it.
 *
 *  - ratePerMinute: max saves started per minute (token bucket, EMAIL_REGISTRY_SAVE_RATE_PER_MINUTE);
 *    concurrency: saves in flight at once.
 *  - Durable when a journal is attached (registry_sync_queue in the bulk database): every save is
 *    recorded BEFORE it is attempted, marked synced when confirmed, and reloaded after a restart.
 *    Without a journal (tests, bulk module disabled) it behaves as an in-memory queue.
 *  - Transient failures (unavailable / rate limited / token rejected) are retried with exponential
 *    back-off + jitter. A 429 or an outage pauses the WHOLE queue (Retry-After honoured), so other
 *    records do not keep hitting a registry that is refusing requests. Background saves call the
 *    registry with its inner retries switched off, so one save is one request.
 *  - After maxAttempts, or on a permanent error (422 validation), a record is parked as 'failed'
 *    (dead letter): kept, visible per job, and re-queued only by retryFailed() (manual retry).
 *  - Until a save is confirmed, the result is held in `pending` so a repeat request in this
 *    process reuses it instead of paying the provider again.
 */
import { backoffDelay } from '../errors.js';

const TRANSIENT = new Set(['registry_unavailable', 'registry_rate_limited', 'registry_unauthorized']);

export function createSaveQueue({
  store,
  ratePerMinute = 90,
  concurrency = 4,
  maxAttempts = 8,
  baseDelayMs = 2_000,
  maxDelayMs = 10 * 60_000,
  journal = null,
  logger = console,
  random = Math.random,
}) {
  const queue = []; // items waiting: { payload, attempts, notBefore, callbacks, journalId, meta }
  const byKey = new Map(); // journalId (or email when not journaled) -> queued or running item
  const pending = new Map(); // normalized email -> payload (not yet confirmed saved)
  const stats = { saved: 0, failed: 0, rateLimited: 0, transientErrors: 0, lastError: null, lastErrorAt: null, lastSavedAt: null };
  let active = 0;
  let tokens = Math.max(1, ratePerMinute);
  let lastRefill = Date.now();
  let timer = null;
  let idleWaiters = [];
  let pausedUntil = 0; // whole queue paused (429 / outage)
  let pauseStreak = 0;
  let stopped = false;

  const log = (level, event, fields) => logger[level]?.(`[registry] ${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}`);
  const domainOf = (email) => String(email).split('@')[1] || '';

  /** Journal writes must never break verification (e.g. the database is closing during shutdown). */
  function safe(fn, fallback = null) {
    if (!journal) return fallback;
    try {
      return fn(journal);
    } catch (err) {
      log('error', 'registry_journal_error', { error: err.message });
      return fallback;
    }
  }

  function refill() {
    const now = Date.now();
    tokens = Math.min(ratePerMinute, tokens + ((now - lastRefill) / 60_000) * ratePerMinute);
    lastRefill = now;
  }

  function schedule(ms) {
    if (timer || stopped) return;
    // Referenced on purpose: records waiting for a back-off / pause must still be sent. The timer
    // only exists while records are queued, and stop() clears it on shutdown.
    timer = setTimeout(() => {
      timer = null;
      pump();
    }, ms);
  }

  function settleIdle() {
    if (active === 0 && queue.length === 0 && !timer) {
      for (const w of idleWaiters) w();
      idleWaiters = [];
    }
  }

  function pump() {
    if (stopped) return;
    refill();
    const now = Date.now();
    if (pausedUntil > now && queue.length) {
      schedule(pausedUntil - now);
      return;
    }
    while (active < concurrency && queue.length) {
      const t = Date.now();
      const idx = queue.findIndex((it) => it.notBefore <= t);
      if (idx === -1) break;
      if (tokens < 1) {
        schedule(Math.ceil(((1 - tokens) / ratePerMinute) * 60_000));
        return;
      }
      tokens -= 1;
      const item = queue.splice(idx, 1)[0];
      item.running = true;
      active += 1;
      run(item).finally(() => {
        active -= 1;
        pump();
      });
    }
    if (queue.length && active < concurrency) {
      const next = Math.min(...queue.map((it) => it.notBefore));
      schedule(Math.max(10, next - Date.now()));
      return;
    }
    settleIdle();
  }

  function done(item, ok, record, err) {
    byKey.delete(item.key);
    for (const cb of item.callbacks) {
      try {
        cb(ok, record, err);
      } catch {
        /* a callback must not break the queue */
      }
    }
  }

  async function run(item) {
    item.attempts += 1;
    const started = Date.now();
    try {
      const { record } = await store.save(item.payload, { retry: false });
      if (stopped && journal) return; // database may be closed; the row stays pending and is re-sent (upsert) next start
      pending.delete(item.payload.email);
      stats.saved += 1;
      stats.lastSavedAt = new Date().toISOString();
      pauseStreak = 0;
      safe((j) => j.synced(item.journalId, record?.id ?? null));
      done(item, true, record);
    } catch (err) {
      if (stopped) return;
      const transient = TRANSIENT.has(err.code);
      stats.lastError = err.code || 'error';
      stats.lastErrorAt = new Date().toISOString();
      if (err.code === 'registry_rate_limited') stats.rateLimited += 1;
      if (transient && item.attempts < maxAttempts) {
        stats.transientErrors += 1;
        const delay = backoffDelay(item.attempts, { baseMs: baseDelayMs, maxMs: maxDelayMs, retryAfterMs: err.retryAfterMs, random });
        item.notBefore = Date.now() + delay;
        if (err.code === 'registry_rate_limited' || err.code === 'registry_unavailable') {
          // The registry is refusing everyone: pause the whole queue, not only this record.
          pauseStreak += 1;
          const pause = backoffDelay(pauseStreak, { baseMs: baseDelayMs, maxMs: maxDelayMs, retryAfterMs: err.retryAfterMs, random });
          pausedUntil = Math.max(pausedUntil, Date.now() + pause);
        }
        safe((j) => j.retrying(item.journalId, { attempts: item.attempts, nextAt: new Date(item.notBefore).toISOString(), err }));
        log('warn', 'registry_save_retry', {
          code: err.code, http_status: err.httpStatus ?? err.status, attempt: item.attempts, next_in_ms: delay, paused_ms: Math.max(0, pausedUntil - Date.now()),
          job_id: item.meta?.jobId ?? null, ms: Date.now() - started, domain: domainOf(item.payload.email),
        });
        item.running = false;
        queue.push(item);
        return;
      }
      pending.delete(item.payload.email);
      stats.failed += 1;
      safe((j) => j.failed(item.journalId, { attempts: item.attempts, err }));
      log('error', 'registry_save_failed', {
        code: err.code, http_status: err.httpStatus ?? err.status, attempts: item.attempts, permanent: !transient,
        job_id: item.meta?.jobId ?? null, domain: domainOf(item.payload.email),
      });
      done(item, false, null, err);
    }
  }

  /** Put an item in the queue, merging it with a queued/running item for the same record. */
  function add(payload, { onDone, meta = {}, journalId = null, attempts = 0, notBefore = 0 } = {}) {
    pending.set(payload.email, payload);
    const key = journalId ?? `mem:${meta.jobId ?? ''}:${payload.email}`;
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.running) existing.payload = payload; // newest result wins (the registry stores one record per email)
      if (onDone) existing.callbacks.push(onDone);
      return existing;
    }
    const item = { key, payload, attempts, notBefore, callbacks: onDone ? [onDone] : [], journalId, meta, running: false };
    byKey.set(key, item);
    queue.push(item);
    return item;
  }

  /** Records for one source: [{ payload, onDone, meta }] -> journaled in ONE transaction, then queued. */
  function enqueueMany(list) {
    if (!list.length) return;
    const ids = safe((j) => j.addMany(list.map((x) => ({ payload: x.payload, meta: x.meta || {} }))), null);
    list.forEach((x, i) => add(x.payload, { onDone: x.onDone, meta: x.meta || {}, journalId: ids?.[i] ?? null }));
    pump();
  }

  /** Re-queue journal rows (after a restart, or a manual retry of failed rows). */
  function loadRows(rows) {
    for (const r of rows) {
      let payload;
      try {
        payload = JSON.parse(r.payload_json);
      } catch {
        continue;
      }
      add(payload, { journalId: r.id, attempts: r.attempts || 0, notBefore: r.next_attempt_at ? Date.parse(r.next_attempt_at) || 0 : 0, meta: { jobId: r.job_id, batchId: r.batch_id } });
    }
    pump();
    return rows.length;
  }

  return {
    pending,
    /** Queue a save; onDone(ok, record, err) is called when it is saved or given up. meta: { jobId, batchId, source }. */
    enqueue(payload, onDone, meta) {
      enqueueMany([{ payload, onDone, meta }]);
    },
    enqueueMany,
    /** Save now (single verifications). On a transient failure the save is queued for retry and the error rethrown. */
    async saveNow(payload, meta = {}) {
      pending.set(payload.email, payload);
      refill();
      tokens -= 1; // counts against the same budget (may go briefly negative)
      try {
        const r = await store.save(payload);
        pending.delete(payload.email);
        stats.saved += 1;
        return r;
      } catch (err) {
        if (TRANSIENT.has(err.code)) {
          const ids = safe((j) => j.addMany([{ payload, meta }]), null);
          add(payload, { journalId: ids?.[0] ?? null, attempts: 1, notBefore: Date.now() + baseDelayMs, meta });
          pump();
        } else {
          pending.delete(payload.email);
          stats.failed += 1;
        }
        throw err;
      }
    },
    /**
     * Make the queue durable. Anything queued in memory so far is journaled, then every pending row
     * left by a previous run is loaded (recovery). Old synced rows are purged.
     */
    attachJournal(j) {
      journal = j;
      safe((jj) => jj.purgeSynced());
      const unjournaled = [...byKey.values()].filter((it) => it.journalId == null);
      for (const it of unjournaled) {
        const ids = safe((jj) => jj.addMany([{ payload: it.payload, meta: it.meta }]), null);
        if (ids?.[0] != null) {
          byKey.delete(it.key);
          it.journalId = ids[0];
          it.key = ids[0];
          byKey.set(it.key, it);
        }
      }
      const rows = safe((jj) => jj.pendingRows(), []);
      const fresh = rows.filter((r) => !byKey.has(r.id));
      if (fresh.length) log('info', 'registry_sync_recovered', { records: fresh.length });
      return loadRows(fresh);
    },
    /** Manual retry: failed (dead-letter) rows, optionally of one job, go back to pending. */
    retryFailed(filter = {}) {
      const rows = safe((j) => j.requeueFailed(filter), []);
      if (rows.length) log('info', 'registry_sync_manual_retry', { records: rows.length, job_id: filter.jobId ?? null });
      return loadRows(rows);
    },
    /** A result verified earlier whose save is not confirmed yet (in memory, or journaled before a restart). */
    pendingPayload(email) {
      return pending.get(email) || safe((j) => j.findPending(email), null);
    },
    stats: () => ({
      queued: queue.length + active,
      active,
      saved: stats.saved,
      failed: stats.failed,
      rateLimited: stats.rateLimited,
      transientErrors: stats.transientErrors,
      lastError: stats.lastError,
      lastErrorAt: stats.lastErrorAt,
      lastSavedAt: stats.lastSavedAt,
      pausedUntil: pausedUntil > Date.now() ? new Date(pausedUntil).toISOString() : null,
      durable: Boolean(journal),
      ...(journal ? { journal: safe((j) => j.stats(), null) } : {}),
    }),
    /** Resolves when nothing is queued or running (tests, graceful shutdown). */
    idle() {
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        settleIdle();
      });
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      timer = null;
      queue.length = 0;
      byKey.clear();
      for (const w of idleWaiters) w();
      idleWaiters = [];
    },
  };
}
