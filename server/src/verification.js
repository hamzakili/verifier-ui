/**
 * Unified verification service. Routes every request to the adapter for the
 * active provider + mode, so routes never deal with provider-specific APIs.
 *
 * No automatic fallback: if the active provider fails, the error is returned and
 * the user decides whether to switch providers (prevents surprise credit spend).
 */
import { createHash } from 'node:crypto';
import { ApiError, unconfirmedSubmission } from './errors.js';
import { createMockClient } from './mock.js';
import { createNeverBounceClient } from './neverbounce.js';
import { createNeverBounceAdapter } from './providers/neverbounceAdapter.js';
import { createMillionVerifierAdapter, MILLIONVERIFIER_FLAGS } from './providers/millionverifier.js';
import { createRateLimiter, withRateLimit } from './providers/rateLimiter.js';

// Public bulk job ids carry their provider + mode so status/results always reach the
// right backend, even after the user switches provider mid-job: e.g. "mv_32585142",
// "nb_123456", "mv-mock_mock_1001".
const JOB_PREFIX = { millionverifier: 'mv', neverbounce: 'nb' };
const PREFIX_PROVIDER = { mv: 'millionverifier', nb: 'neverbounce' };
const JOB_ID_RE = /^(mv|nb)(-mock)?_(.+)$/;

const INFLIGHT_TTL_MS = 6 * 60 * 60 * 1000;
const RESULTS_CACHE_MAX = 20;

/**
 * A provider job the provider itself reports as stopped. 'paused' (MillionVerifier: usually not enough
 * credits) can be resumed at the provider and the SAME job re-attached; anything else (canceled, error,
 * NeverBounce failed) will never produce results.
 */
export const providerFailureCode = (rawStatus) => (rawStatus === 'paused' ? 'provider_job_paused' : 'provider_job_failed');

export function createVerificationService({ config, registry }) {
  // One limiter per provider account, shared by all jobs and requests (queues, never blocks a job),
  // plus separate lanes for uploads (submissions) and for watching existing provider jobs.
  const makeLimiters = (limits) => ({
    account: createRateLimiter(limits),
    submit: limits.submit ? createRateLimiter(limits.submit) : null,
    monitor: limits.monitor ? createRateLimiter(limits.monitor) : null,
  });
  const limiters = {
    millionverifier: makeLimiters(config.providers.millionverifier.limits),
    neverbounce: makeLimiters(config.providers.neverbounce.limits),
  };
  const limited = (target, l) => withRateLimit(target, l.account, { submit: l.submit, monitor: l.monitor });
  const live = {
    millionverifier: registry.isConfigured('millionverifier')
      ? limited(createMillionVerifierAdapter(config.providers.millionverifier), limiters.millionverifier)
      : null,
    neverbounce: registry.isConfigured('neverbounce')
      ? createNeverBounceAdapter(limited(createNeverBounceClient(config.providers.neverbounce.apiKey), limiters.neverbounce))
      : null,
  };
  const laneStats = (l) => ({ ...l.account.stats(), submit: l.submit?.stats() ?? null, monitor: l.monitor?.stats() ?? null });

  // Separate sandbox per provider: balances are never shared or combined.
  const mock = {
    millionverifier: createNeverBounceAdapter(createMockClient({ startingCredits: config.mockStartingCredits }), {
      availableFlags: MILLIONVERIFIER_FLAGS,
    }),
    neverbounce: createNeverBounceAdapter(createMockClient({ startingCredits: config.mockStartingCredits })),
  };

  const inflight = new Map(); // submission fingerprint -> { jobId, at }
  const jobFingerprints = new Map(); // jobId -> fingerprint
  const resultsCache = new Map(); // jobId -> results payload
  const finalizing = new Map(); // jobId -> Promise (dedupes concurrent results fetches)

  /**
   * Mode for the active provider: mock if requested, or if the provider has no key.
   * `providerOverride` pins a specific provider (bulk verification jobs keep the provider
   * they were created with, even if the active provider is switched mid-job).
   */
  function resolve(requestedMode, providerOverride) {
    const provider = providerOverride && registry.isValid(providerOverride) ? providerOverride : registry.getActive();
    const mode = !registry.isConfigured(provider) || requestedMode === 'mock' ? 'mock' : 'live';
    return { provider, mode, adapter: mode === 'live' ? live[provider] : mock[provider] };
  }

  function resolveJob(jobId) {
    const m = JOB_ID_RE.exec(String(jobId));
    if (!m) throw new ApiError(404, 'job_not_found', 'Unknown job id. It may have been created before the server was updated.');
    const provider = PREFIX_PROVIDER[m[1]];
    const mode = m[2] ? 'mock' : 'live';
    const adapter = mode === 'live' ? live[provider] : mock[provider];
    if (!adapter) {
      throw new ApiError(409, 'provider_not_configured', `This job belongs to ${registry.nameOf(provider)}, which is no longer configured.`);
    }
    return { provider, mode, rawId: m[3], adapter };
  }

  const fingerprint = (provider, mode, rows) =>
    createHash('sha256')
      .update(`${provider}|${mode}|`)
      .update(rows.map((r) => r.email.toLowerCase()).sort().join('\n'))
      .digest('hex');

  function releaseJob(jobId) {
    const fp = jobFingerprints.get(jobId);
    if (fp) inflight.delete(fp);
    jobFingerprints.delete(jobId);
  }

  return {
    resolve,

    /** Provider request limiter state (queue depth etc.), for status/diagnostics. */
    limiterStats: () => ({ millionverifier: laneStats(limiters.millionverifier), neverbounce: laneStats(limiters.neverbounce) }),

    /** The adapter for a provider + mode, or null when that provider has no key (live). */
    adapterFor: (provider, mode) => (mode === 'live' ? live[provider] : mock[provider]) || null,

    /**
     * Re-attach to a live provider job created earlier (e.g. before a server restart). Provider
     * jobs are stateless from this service's point of view, so this only rebuilds the public id.
     */
    resumeBulkJob({ provider, rawId }) {
      if (!live[provider]) {
        throw new ApiError(409, 'provider_not_configured', `${registry.nameOf(provider)} is no longer configured; the job cannot be resumed.`);
      }
      return { provider, mode: 'live', jobId: `${JOB_PREFIX[provider]}_${rawId}`, duplicate: false };
    },

    /**
     * Account balance for the active provider. `mode` is the verification mode; `balanceSource`
     * says where the balance came from. MillionVerifier always reports its real account balance
     * when a key is configured (the mock sandbox spends no real credits, so the real balance
     * still applies); the simulated sandbox balance is only used when there is no key.
     * NeverBounce behaviour is unchanged (sandbox balance in mock mode).
     */
    async credits(requestedMode) {
      const { provider, mode, adapter } = resolve(requestedMode);
      if (provider === 'millionverifier' && live.millionverifier) {
        const c = await live.millionverifier.getCredits();
        return { provider, mode, balanceSource: 'live', ...c };
      }
      const c = await adapter.getCredits();
      return { provider, mode, balanceSource: mode, ...c };
    },

    async verifySingle(email, requestedMode) {
      const { provider, mode, adapter } = resolve(requestedMode);
      const r = await adapter.verifySingle(email);
      return { provider, mode, ...r };
    },

    /**
     * rows: [{ id, email }] — already de-duplicated and validated.
     * options.provider pins the provider (default: the active one).
     * Returns providerJobRef (the provider's own job id) for live jobs so callers can re-attach.
     */
    /**
     * options.dedupe: return the still-running job for an identical submission (legacy
     * /api/verify/bulk double-submit protection only; independent jobs never share a job).
     * options.onSubmitted(ref) runs as soon as a live provider accepted the upload.
     */
    async createBulkJob(rows, filename, requestedMode, { provider: pinned, dedupe = false, onSubmitted } = {}) {
      const { provider, mode, adapter } = resolve(requestedMode, pinned);

      const fp = dedupe ? fingerprint(provider, mode, rows) : null;
      const existing = fp && inflight.get(fp);
      if (existing && Date.now() - existing.at < INFLIGHT_TTL_MS) {
        const m = JOB_ID_RE.exec(existing.jobId);
        return { provider, mode, jobId: existing.jobId, duplicate: true, providerJobRef: mode === 'live' && m ? m[3] : null };
      }

      let rawId;
      try {
        rawId = await adapter.createJob(rows, filename);
      } catch (err) {
        throw mode === 'live' && err.requestSent === 'unknown' ? unconfirmedSubmission(provider, err) : err;
      }
      if (mode === 'live') onSubmitted?.(rawId);
      const jobId = `${JOB_PREFIX[provider]}${mode === 'mock' ? '-mock' : ''}_${rawId}`;
      if (fp) {
        inflight.set(fp, { jobId, at: Date.now() });
        jobFingerprints.set(jobId, fp);
      }
      return { provider, mode, jobId, duplicate: false, providerJobRef: mode === 'live' ? rawId : null };
    },

    async bulkStatus(jobId) {
      const { provider, mode, rawId, adapter } = resolveJob(jobId);
      const s = await adapter.jobStatus(rawId);
      if (s.stage === 'failed') releaseJob(jobId);
      return { provider, mode, jobId, ...s, ...(s.stage === 'failed' ? { failureCode: providerFailureCode(s.rawStatus) } : {}) };
    },

    async bulkResults(jobId) {
      const cached = resultsCache.get(jobId);
      if (cached) return cached;
      if (finalizing.has(jobId)) return finalizing.get(jobId);

      const { provider, mode, rawId, adapter } = resolveJob(jobId);
      const task = (async () => {
        const { results, creditsUsed } = await adapter.jobResults(rawId);
        let creditsRemaining = null;
        try {
          creditsRemaining = (await adapter.getCredits()).creditsRemaining;
        } catch {
          /* balance is optional here; the UI can refresh it */
        }
        const payload = { provider, mode, jobId, results, creditsUsed, creditsRemaining };
        resultsCache.set(jobId, payload);
        if (resultsCache.size > RESULTS_CACHE_MAX) resultsCache.delete(resultsCache.keys().next().value);
        releaseJob(jobId);
        return payload;
      })();

      finalizing.set(jobId, task);
      try {
        return await task;
      } finally {
        finalizing.delete(jobId);
      }
    },

    resetMock() {
      mock.millionverifier.reset?.();
      mock.neverbounce.reset?.();
    },
  };
}
