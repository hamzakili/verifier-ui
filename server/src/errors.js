/**
 * A normalized error the routes can turn into a clean JSON response.
 * `code` is a stable machine-readable identifier the UI can switch on.
 */
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// NeverBounce returns HTTP 200 with a `status` field for most failures.
// Map those to meaningful HTTP status codes for the frontend.
const NB_STATUS_MAP = {
  auth_failure: [401, 'auth_failure', 'NeverBounce rejected the API key. Check NEVERBOUNCE_API_KEY.'],
  bad_referrer: [403, 'bad_referrer', 'NeverBounce rejected the request origin (bad referrer).'],
  throttle_triggered: [429, 'rate_limited', 'NeverBounce rate limit reached. Please wait a moment and retry.'],
  temp_unavail: [503, 'temp_unavailable', 'NeverBounce is temporarily unavailable. Please retry shortly.'],
  general_failure: [502, 'general_failure', 'NeverBounce returned a general failure.'],
};

export function fromNeverBounce(body) {
  const mapped = NB_STATUS_MAP[body?.status];
  const message = body?.message ? `${mapped?.[2] ?? 'NeverBounce error'} (${body.message})` : mapped?.[2];
  if (mapped) return new ApiError(mapped[0], mapped[1], message);
  return new ApiError(502, 'upstream_error', body?.message || 'Unexpected response from NeverBounce.');
}

/**
 * An upload the provider may have received but never confirmed (timeout / dropped connection).
 * Re-sending it automatically could create a second paid provider job, so callers must not
 * retry it on their own; the user decides (after checking the provider dashboard).
 */
export function unconfirmedSubmission(provider, cause) {
  const name = provider === 'neverbounce' ? 'NeverBounce' : 'MillionVerifier';
  return new ApiError(
    502,
    'submission_unconfirmed',
    `${name} did not confirm the upload (${cause?.message || 'no response'}). It may still have been received, so it was not sent again automatically. ` +
      `Check your ${name} dashboard, then retry this batch to submit it again.`,
  );
}

/**
 * Was a request possibly delivered even though it failed on our side? A timeout or a dropped
 * connection is ambiguous; DNS failure / connection refused means it was never sent.
 */
export function requestSentState(err) {
  const code = err?.cause?.code || err?.code;
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_INVALID_URL'].includes(code)) return 'no';
  return 'unknown';
}

// ------------------------------------------------------------------ retry helpers

const MAX_RETRY_AFTER_MS = 15 * 60_000;

/** Retry-After header (seconds or HTTP date) -> milliseconds, or null. Capped at 15 minutes. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  let ms = null;
  if (/^\d+(\.\d+)?$/.test(s)) ms = Number(s) * 1000;
  else {
    const at = Date.parse(s);
    if (Number.isFinite(at)) ms = at - now;
  }
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

/**
 * Exponential back-off with "equal jitter" (half fixed, half random) so concurrent jobs do not retry
 * in lock-step, never shorter than a server-provided Retry-After.
 * attempt: 1 for the first retry.
 */
export function backoffDelay(attempt, { baseMs = 1_000, maxMs = 60_000, retryAfterMs = null, random = Math.random } = {}) {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jittered = exp / 2 + random() * (exp / 2);
  return Math.round(Math.max(jittered, retryAfterMs || 0));
}

/** Jitter around a fixed delay: [ms/2, ms]. */
export const jitter = (ms, random = Math.random) => Math.round(ms / 2 + random() * (ms / 2));

/**
 * One classification for every provider / registry failure, used by the engine, the runner and the
 * logs. `transient`: waiting and asking again can help. Never decides to RE-SUBMIT anything: an
 * upload that may have been received is 'unconfirmed' (not transient).
 *
 * categories: rate_limited | monitor_pending | timeout | network | server | malformed | registry |
 *             auth | insufficient_credits | ip_blocked | invalid_job | provider_job_failed |
 *             provider_job_paused | monitor_timeout | unconfirmed | permanent
 */
/**
 * A provider error message for a job that the provider ALREADY accepted (status checks, report
 * downloads, monitoring timeouts). Generic "unavailable" messages advise switching provider, which
 * is right before an upload but would pay twice for a submitted file: that advice is removed here.
 */
export function monitoringMessage(message) {
  return String(message ?? '').replace(/\s*You can retry shortly, or switch to NeverBounce manually\.?/gi, '').trim();
}

export function classifyProviderError(err) {
  const code = err?.code;
  const status = err?.status;
  const retryAfterMs = err?.retryAfterMs ?? null;
  const out = (category, transient) => ({ category, transient, retryAfterMs, code: code ?? null, status: status ?? null });
  if (code === 'submission_unconfirmed') return out('unconfirmed', false);
  if (code === 'provider_monitor_pending') return out('monitor_pending', true);
  if (code === 'registry_unavailable' || code === 'registry_rate_limited' || code === 'registry_unauthorized') return out('registry', true);
  if (code === 'rate_limited' || status === 429) return out('rate_limited', true);
  if (code === 'auth_failure' || status === 401) return out('auth', false);
  if (code === 'insufficient_credits' || status === 402) return out('insufficient_credits', false);
  if (code === 'ip_blocked' || code === 'bad_referrer' || status === 403) return out('ip_blocked', false);
  if (code === 'provider_job_not_found') return out('invalid_job', false);
  if (code === 'provider_job_failed') return out('provider_job_failed', false);
  if (code === 'provider_job_paused') return out('provider_job_paused', false);
  if (code === 'monitor_timeout') return out('monitor_timeout', false);
  if (err?.reason === 'timeout' || code === 'ETIMEDOUT') return out('timeout', true);
  if (code === 'network_error' || err?.reason === 'network' || code === 'ECONNRESET' || err?.name === 'TypeError') return out('network', true);
  if (code === 'upstream_error') return out('malformed', true);
  if (code === 'provider_unavailable' || code === 'temp_unavailable' || code === 'general_failure' || (status >= 500 && status < 600)) return out('server', true);
  return out('permanent', false);
}

// ------------------------------------------------------------------ SQLite

const SQLITE_PRIMARY = { 5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED', 8: 'SQLITE_READONLY', 10: 'SQLITE_IOERR', 11: 'SQLITE_CORRUPT', 13: 'SQLITE_FULL', 19: 'SQLITE_CONSTRAINT', 26: 'SQLITE_NOTADB' };

/**
 * node:sqlite errors carry a numeric `errcode` (extended code; the primary code is the low byte, e.g.
 * SQLITE_BUSY_SNAPSHOT 517 -> SQLITE_BUSY). Returns null for anything that is not an SQLite error.
 *   transient: BUSY / LOCKED (another writer; retry)          storage: FULL / IOERR / READONLY (ops must act; retry later)
 *   fatal: CORRUPT / NOTADB (stop and restore from backup)    constraint: a bug or a duplicate write (never retried blindly)
 */
export function classifySqliteError(err) {
  if (!err || err.code !== 'ERR_SQLITE_ERROR' || typeof err.errcode !== 'number') return null;
  const name = SQLITE_PRIMARY[err.errcode & 0xff] || `SQLITE_${err.errcode & 0xff}`;
  const extended = err.errcode === 517 ? 'SQLITE_BUSY_SNAPSHOT' : name;
  if (name === 'SQLITE_BUSY' || name === 'SQLITE_LOCKED') return { name: extended, kind: 'database', transient: true };
  if (name === 'SQLITE_FULL' || name === 'SQLITE_IOERR' || name === 'SQLITE_READONLY') return { name, kind: 'storage', transient: true };
  if (name === 'SQLITE_CORRUPT' || name === 'SQLITE_NOTADB') return { name, kind: 'database', transient: false, fatal: true };
  if (name === 'SQLITE_CONSTRAINT') return { name, kind: 'database', transient: false };
  return { name, kind: 'database', transient: false };
}

/** Remove credentials from anything that may end up in a log line (URLs with key=/api= params, bearer tokens). */
export function redact(text) {
  return String(text ?? '')
    .replace(/([?&](?:key|api|api_key|apikey|token)=)[^&\s"']+/gi, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***');
}
