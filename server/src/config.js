/**
 * Reads and validates server configuration once at startup.
 * API keys are kept here and in the provider adapters only — never sent to the client.
 */
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROVIDER_IDS, FALLBACK_DEFAULT_PROVIDER } from './providers/registry.js';

const SERVER_DIR = fileURLToPath(new URL('..', import.meta.url));
// Under `node --test` nothing is written to the real data/storage folders unless a test asks for it.
const UNDER_TEST = Boolean(process.env.NODE_TEST_CONTEXT);

const DEFAULT_MV_API_URL = 'https://api.millionverifier.com/api/v3/';
const DEFAULT_MV_BULK_URL = 'https://bulkapi.millionverifier.com/bulkapi/v2/';

function httpsUrl(value, fallback, name, warnings) {
  const raw = (value || '').trim();
  if (!raw) return fallback;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') throw new Error('must use https');
    return u.href.endsWith('/') ? u.href : `${u.href}/`;
  } catch {
    warnings.push(`${name} is not a valid https URL; using ${fallback}`);
    return fallback;
  }
}

function positiveInt(value, fallback, allowZero = false) {
  const n = Number(value);
  return Number.isInteger(n) && (n > 0 || (allowZero && n === 0)) ? n : fallback;
}

/** Integer setting within [min, max]; anything else falls back to the default (or is clamped) with a warning. */
function boundedInt(env, name, fallback, min, max, warnings) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    warnings.push(`${name}="${String(raw).slice(0, 40)}" is not an integer; using ${fallback}`);
    return fallback;
  }
  if (n < min || n > max) {
    const v = Math.min(max, Math.max(min, n));
    warnings.push(`${name}=${n} is outside ${min}–${max}; using ${v}`);
    return v;
  }
  return n;
}

/** Account-level and per-lane request limits for one provider (see providers/rateLimiter.js). */
function providerLimits(env, prefix, warnings) {
  return {
    maxConcurrent: positiveInt(env[`${prefix}_MAX_CONCURRENT_REQUESTS`], 10),
    perSecond: positiveInt(env[`${prefix}_REQUESTS_PER_SECOND`], 20),
    // Uploads (new provider jobs) in flight at once, across every bulk job.
    submit: { maxConcurrent: boundedInt(env, `${prefix}_MAX_CONCURRENT_SUBMISSIONS`, 2, 1, 20, warnings), perSecond: 0 },
    // Status / results requests for existing provider jobs.
    monitor: {
      maxConcurrent: boundedInt(env, `${prefix}_MAX_CONCURRENT_MONITOR_REQUESTS`, 4, 1, 50, warnings),
      perSecond: boundedInt(env, `${prefix}_MONITOR_REQUESTS_PER_SECOND`, 5, 1, 100, warnings),
    },
  };
}

export function loadConfig(env = process.env) {
  const warnings = [];

  let defaultProvider = (env.DEFAULT_VERIFICATION_PROVIDER || '').trim().toLowerCase();
  if (!defaultProvider) {
    defaultProvider = FALLBACK_DEFAULT_PROVIDER;
  } else if (!PROVIDER_IDS.includes(defaultProvider)) {
    warnings.push(
      `DEFAULT_VERIFICATION_PROVIDER="${defaultProvider}" is not supported (use ${PROVIDER_IDS.join(' or ')}); using ${FALLBACK_DEFAULT_PROVIDER}`,
    );
    defaultProvider = FALLBACK_DEFAULT_PROVIDER;
  }

  const config = {
    port: Number(env.PORT) || 4000,
    corsOrigins: (env.CORS_ORIGIN || 'http://localhost:5173').split(',').map((s) => s.trim()).filter(Boolean),
    maxBulkEmails: Number(env.MAX_BULK_EMAILS) || 25_000,
    mockStartingCredits: Number(env.MOCK_STARTING_CREDITS) || 10_000,
    defaultProvider,
    providers: {
      millionverifier: {
        apiKey: (env.MILLIONVERIFIER_API_KEY || '').trim(),
        apiUrl: httpsUrl(env.MILLIONVERIFIER_API_URL, DEFAULT_MV_API_URL, 'MILLIONVERIFIER_API_URL', warnings),
        bulkApiUrl: httpsUrl(env.MILLIONVERIFIER_BULK_API_URL, DEFAULT_MV_BULK_URL, 'MILLIONVERIFIER_BULK_API_URL', warnings),
        // Account-level request limits shared by all jobs (set them to what your plan allows).
        limits: providerLimits(env, 'MILLIONVERIFIER', warnings),
      },
      neverbounce: {
        apiKey: (env.NEVERBOUNCE_API_KEY || '').trim(),
        limits: providerLimits(env, 'NEVERBOUNCE', warnings),
      },
    },
    // Watching an already-submitted provider job: transient errors (monitor_pending, 429, 5xx,
    // timeouts) are retried with back-off and NEVER re-submit the job. Monitoring gives up only after
    // this long without a single successful status check (default 6 h).
    providerMonitor: {
      maxMs: boundedInt(env, 'PROVIDER_MONITOR_MAX_MS', 6 * 60 * 60_000, 60_000, 48 * 60 * 60_000, warnings),
      maxBackoffMs: boundedInt(env, 'PROVIDER_MONITOR_MAX_BACKOFF_MS', 60_000, 1_000, 15 * 60_000, warnings),
    },
    // Centralized email registry: the Laravel Email Registry API (server-side only; the token never reaches the browser).
    registryApi: {
      url: (env.EMAIL_REGISTRY_API_URL || '').trim().replace(/\/+$/, ''),
      token: (env.EMAIL_REGISTRY_API_TOKEN || '').trim(),
      timeoutMs: positiveInt(env.EMAIL_REGISTRY_TIMEOUT, 15_000),
      connectTimeoutMs: positiveInt(env.EMAIL_REGISTRY_CONNECT_TIMEOUT, 5_000),
    },
    registryOptions: {
      // block (default): refuse to verify when the registry can't be checked; provider: verify anyway.
      fallback: (env.EMAIL_REGISTRY_FALLBACK || 'block').trim().toLowerCase() === 'provider' ? 'provider' : 'block',
      // Re-verify stored results older than this many days (0 = reuse forever).
      maxAgeDays: positiveInt(env.EMAIL_REGISTRY_MAX_AGE_DAYS, 0, true),
      // Saves per minute; keep below the registry's API_RATE_LIMIT (Laravel default 120/min per IP).
      saveRatePerMinute: positiveInt(env.EMAIL_REGISTRY_SAVE_RATE_PER_MINUTE, 90),
      // Durable registry synchronisation (registry_sync_queue): requests in flight, attempts per
      // record before it is parked as "failed" (manual retry from the job page), longest back-off.
      saveQueue: {
        concurrency: boundedInt(env, 'EMAIL_REGISTRY_SYNC_CONCURRENCY', 2, 1, 10, warnings),
        maxAttempts: boundedInt(env, 'EMAIL_REGISTRY_SYNC_MAX_ATTEMPTS', 12, 1, 100, warnings),
        maxDelayMs: boundedInt(env, 'EMAIL_REGISTRY_SYNC_MAX_BACKOFF_MS', 10 * 60_000, 1_000, 60 * 60_000, warnings),
      },
    },
    // Bulk Verification Jobs: persistent job state (SQLite) and private result-file storage.
    bulk: {
      dbFile: (env.BULK_DB_FILE || '').trim() || (UNDER_TEST ? ':memory:' : join(SERVER_DIR, 'data', 'bulk-verification.sqlite')),
      storageDir: (env.BULK_STORAGE_DIR || '').trim() || (UNDER_TEST ? join(tmpdir(), `verifier-bulk-test-${process.pid}`) : join(SERVER_DIR, 'storage', 'bulk-files')),
      // Independent jobs run side by side; these are capacity limits, not ownership locks.
      // Recommended production start: 3 (validate provider capacity before raising it).
      maxConcurrentJobs: boundedInt(env, 'BULK_MAX_CONCURRENT_JOBS', 3, 1, 20, warnings),
      batchConcurrency: boundedInt(env, 'BULK_BATCH_CONCURRENCY', 1, 1, 5, warnings), // batches of ONE job in flight at once
      leaseMs: boundedInt(env, 'BULK_LEASE_MS', 120_000, 10_000, 30 * 60_000, warnings), // batch lease; renewed while working
      pollMs: boundedInt(env, 'BULK_POLL_MS', 3_000, 250, 60_000, warnings),
      dbBusyTimeoutMs: boundedInt(env, 'BULK_DB_BUSY_TIMEOUT_MS', 10_000, 1_000, 120_000, warnings),
      sweepMs: boundedInt(env, 'BULK_SWEEP_MS', 60_000, 5_000, 30 * 60_000, warnings),
    },
    warnings,
  };

  const reg = config.registryApi;
  config.registryEnabled = false;
  const enabledFlag = (env.EMAIL_REGISTRY_ENABLED ?? '').trim().toLowerCase();
  if (['false', '0', 'no', 'off'].includes(enabledFlag)) {
    warnings.push('EMAIL_REGISTRY_ENABLED=false: the email registry is switched off; every email goes straight to the provider');
  } else if (reg.url || reg.token) {
    let ok = true;
    try {
      const u = new URL(reg.url);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
        warnings.push('EMAIL_REGISTRY_API_URL must use https:// unless it points to this machine (the token is sent with every request); registry DISABLED');
        ok = false;
      }
    } catch {
      warnings.push('EMAIL_REGISTRY_API_URL is not a valid URL; registry DISABLED');
      ok = false;
    }
    if (!reg.token) {
      warnings.push(
        env.EMAIL_REGISTRY_API_KEY
          ? 'EMAIL_REGISTRY_API_KEY is no longer used: set EMAIL_REGISTRY_API_TOKEN (the Laravel REGISTRY_API_TOKEN); registry DISABLED'
          : 'EMAIL_REGISTRY_API_TOKEN is missing; registry DISABLED',
      );
      ok = false;
    }
    config.registryEnabled = ok;
  } else {
    warnings.push('Email registry is not configured (EMAIL_REGISTRY_API_URL / EMAIL_REGISTRY_API_TOKEN); every email goes straight to the provider');
  }

  // --- API access control -------------------------------------------------------------
  // token (default): every /api route except /api/health needs "Authorization: Bearer <token>"
  // (tokens are created with `npm run token -- create ...`). off: the old single-user behaviour
  // (everything belongs to owner "local"), for local development only. Under `node --test` the
  // default is off so the existing suites keep their owner-header harness; security tests opt in.
  const rawMode = (env.AUTH_MODE || '').trim().toLowerCase();
  let authMode = rawMode || (UNDER_TEST ? 'off' : 'token');
  if (!['token', 'off'].includes(authMode)) {
    warnings.push(`AUTH_MODE="${rawMode.slice(0, 20)}" is not supported (use token or off); using token`);
    authMode = 'token';
  }
  if (authMode === 'off' && !UNDER_TEST) {
    warnings.push('AUTH_MODE=off: the API has NO authentication (single owner "local"). Use only on a private development machine.');
  }
  const trust = (env.TRUST_PROXY ?? 'loopback').trim();
  config.auth = {
    mode: authMode,
    // Failed authentication attempts per client IP before further attempts get 429 (per window).
    failureLimit: boundedInt(env, 'AUTH_FAILURE_LIMIT', 20, 1, 1000, warnings),
    failureWindowMs: boundedInt(env, 'AUTH_FAILURE_WINDOW_MS', 15 * 60_000, 1_000, 24 * 60 * 60_000, warnings),
    // /api/diagnostics: admin token required unless explicitly made public (it never shows paths or owner data).
    diagnosticsPublic: String(env.DIAGNOSTICS_PUBLIC || '').trim().toLowerCase() === 'true',
  };
  // Express "trust proxy": which reverse proxy may set X-Forwarded-For (rate limits are per client IP).
  // Default "loopback": nginx on the same host. "false" disables; a number = hops; or a list of IPs/CIDRs.
  config.trustProxy = trust === 'false' || trust === '' ? false : /^\d+$/.test(trust) ? Number(trust) : trust;
  config.rateLimits = {
    readsPerMinute: boundedInt(env, 'RATE_LIMIT_READS_PER_MINUTE', 600, 10, 100_000, warnings),
    writesPerMinute: boundedInt(env, 'RATE_LIMIT_WRITES_PER_MINUTE', 120, 5, 100_000, warnings),
    downloadsPerMinute: boundedInt(env, 'RATE_LIMIT_DOWNLOADS_PER_MINUTE', 60, 1, 100_000, warnings),
  };

  for (const id of PROVIDER_IDS) {
    if (!config.providers[id].apiKey) {
      warnings.push(`${id} has no API key configured; it will run in Mock Sandbox mode only`);
    }
  }
  if (!config.providers[defaultProvider].apiKey) {
    warnings.push(`The default provider (${defaultProvider}) is not configured — requests will use the Mock Sandbox until a key is added`);
  }

  return config;
}
