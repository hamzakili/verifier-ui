/**
 * API access control: bearer tokens, scopes and rate limits.
 *
 * Token format: "vk_<id>_<secret>"
 *   id      16 hex chars (64 random bits): looks the token up; safe to show and log.
 *   secret  43 base64url chars (256 random bits): never stored, never logged; only its SHA-256 is kept.
 * Tokens belong to an owner (the owner_id on jobs, folders and files), carry one scope and may expire
 * or be revoked. Scopes are ordered: read < write < admin.
 *   read   GET / HEAD requests on the owner's own data
 *   write  read + create, change, delete, start/resume/cancel (spends provider credits)
 *   admin  write + instance-wide settings and shared data (provider switch, mock reset, email registry
 *          records, diagnostics)
 * Responses: 401 missing / malformed / unknown / revoked / expired token (with WWW-Authenticate),
 * 403 valid token whose scope is too low, 404 for another owner's resource (existence is not revealed),
 * 429 when a rate limit is exceeded (with Retry-After).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ApiError } from './errors.js';

export const SCOPES = ['read', 'write', 'admin'];
const RANK = { read: 1, write: 2, admin: 3 };
const TOKEN_SHAPE = /^vk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
/** Owner of every record created before access control existed (and of everything when AUTH_MODE=off). */
export const LEGACY_OWNER = 'local';
const OWNER_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,99}$/;

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

export function validOwnerId(owner) {
  return typeof owner === 'string' && OWNER_SHAPE.test(owner);
}

/** Token persistence in the bulk database (api_tokens, migration 6). */
export function createTokenStore(db) {
  const now = () => new Date().toISOString();
  const publicView = (t) => t && {
    id: t.id, owner_id: t.owner_id, label: t.label, scope: t.scope, created_at: t.created_at,
    expires_at: t.expires_at, revoked_at: t.revoked_at, last_used_at: t.last_used_at,
  };

  return {
    /** Create a token. Returns { token, record }: the full token is available only here. */
    create({ ownerId, scope = 'write', label = null, expiresAt = null }) {
      if (!validOwnerId(ownerId)) throw new Error('Owner ids are 1-100 characters: letters, digits, . _ @ -');
      if (!SCOPES.includes(scope)) throw new Error(`Scope must be one of ${SCOPES.join(', ')}.`);
      if (expiresAt != null && !Number.isFinite(Date.parse(expiresAt))) throw new Error('expiresAt must be an ISO date.');
      const id = randomBytes(8).toString('hex');
      const secret = randomBytes(32).toString('base64url');
      db.run(
        'INSERT INTO api_tokens (id, owner_id, label, scope, secret_sha256, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id, ownerId, label ? String(label).slice(0, 100) : null, scope, sha256(secret), now(), expiresAt ? new Date(expiresAt).toISOString() : null,
      );
      return { token: `vk_${id}_${secret}`, record: publicView(db.get('SELECT * FROM api_tokens WHERE id = ?', id)) };
    },

    list({ ownerId } = {}) {
      return (ownerId ? db.all('SELECT * FROM api_tokens WHERE owner_id = ? ORDER BY created_at', ownerId) : db.all('SELECT * FROM api_tokens ORDER BY created_at')).map(publicView);
    },

    revoke(id) {
      return db.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now(), String(id)).changes > 0;
    },

    /**
     * Check a presented token. Returns { ok: true, token } or { ok: false, code } where code is
     * missing | malformed | invalid | expired. Unknown, wrong-secret and revoked tokens are all
     * "invalid" (no hint about which part was wrong). The comparison is constant-time.
     */
    verify(presented) {
      if (!presented) return { ok: false, code: 'missing' };
      const m = TOKEN_SHAPE.exec(presented);
      if (!m) return { ok: false, code: 'malformed' };
      const row = db.get('SELECT * FROM api_tokens WHERE id = ?', m[1]);
      const expected = Buffer.from(row ? row.secret_sha256 : sha256('no-such-token'), 'hex');
      const given = Buffer.from(sha256(m[2]), 'hex');
      const match = timingSafeEqual(expected, given);
      if (!row || !match || row.revoked_at) return { ok: false, code: 'invalid' };
      if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) return { ok: false, code: 'expired' };
      // last_used_at at most once a minute (no write per request).
      if (!row.last_used_at || Date.now() - Date.parse(row.last_used_at) > 60_000) {
        try {
          db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', now(), row.id);
        } catch {
          /* bookkeeping only */
        }
      }
      return { ok: true, token: publicView(row) };
    },

    /** Owner ids that own data (for choosing the owner of a new token; nothing is guessed). */
    owners() {
      return db.all(
        `SELECT owner_id, SUM(jobs) jobs, SUM(folders) folders, SUM(files) files FROM (
           SELECT owner_id, COUNT(*) jobs, 0 folders, 0 files FROM bulk_verification_jobs GROUP BY owner_id
           UNION ALL SELECT owner_id, 0, COUNT(*), 0 FROM verification_folders WHERE deleted_at IS NULL GROUP BY owner_id
           UNION ALL SELECT owner_id, 0, 0, COUNT(*) FROM verification_files GROUP BY owner_id
         ) GROUP BY owner_id ORDER BY owner_id`,
      );
    },
  };
}

/**
 * Fixed-window rate limiter. key(req) picks the bucket (owner when signed in, else client IP).
 * Over the limit: 429 rate_limited with Retry-After (seconds until the window resets).
 */
export function rateLimit({ windowMs, max, key = (req) => req.auth?.ownerId || req.ip, message = 'Too many requests. Please slow down and retry shortly.', code = 'rate_limited' }) {
  const hits = new Map();
  let windowStart = Date.now();
  return (req, res, next) => {
    const t = Date.now();
    if (t - windowStart >= windowMs) {
      hits.clear();
      windowStart = t;
    }
    const k = key(req);
    const n = (hits.get(k) || 0) + 1;
    hits.set(k, n);
    if (n > max) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((windowStart + windowMs - t) / 1000))));
      return next(new ApiError(429, code, message));
    }
    next();
  };
}

/**
 * Authentication middleware for /api. Sets req.auth = { ownerId, scope, tokenId, mode }.
 * publicPaths: exact paths (relative to /api) that need no token.
 */
export function createAuth({ config, tokens, logger = console }) {
  const mode = config.auth?.mode || 'token';
  const failures = new Map(); // ip -> { n, since }
  const windowMs = config.auth?.failureWindowMs ?? 15 * 60_000;
  const limit = config.auth?.failureLimit ?? 20;

  const blocked = (ip) => {
    const f = failures.get(ip);
    if (!f) return 0;
    if (Date.now() - f.since >= windowMs) {
      failures.delete(ip);
      return 0;
    }
    return f.n >= limit ? Math.ceil((f.since + windowMs - Date.now()) / 1000) : 0;
  };
  const fail = (ip) => {
    const f = failures.get(ip);
    if (!f || Date.now() - f.since >= windowMs) failures.set(ip, { n: 1, since: Date.now() });
    else f.n += 1;
    if (failures.size > 50_000) failures.clear(); // memory bound under a spray of addresses
  };

  const MESSAGES = {
    missing: 'Sign in: this API needs an access token (Authorization: Bearer <token>).',
    malformed: 'The access token is not valid.',
    invalid: 'The access token is not valid.',
    expired: 'The access token has expired. Ask for a new one.',
  };

  function authenticate(req, res, next) {
    if (mode === 'off') {
      req.auth = { ownerId: LEGACY_OWNER, scope: 'admin', tokenId: null, mode };
      return next();
    }
    const wait = blocked(req.ip);
    if (wait) {
      res.setHeader('Retry-After', String(Math.max(1, wait)));
      return next(new ApiError(429, 'auth_rate_limited', 'Too many failed sign-in attempts from this address. Try again later.'));
    }
    const header = req.get('authorization') || '';
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(header)?.[1] || '';
    const v = tokens.verify(presented);
    if (!v.ok) {
      // Only presented-but-wrong tokens count as failed attempts (guessing); a missing token is just
      // a browser that has not signed in yet.
      if (v.code !== 'missing') fail(req.ip);
      if (v.code !== 'missing') {
        // The token id (first part) is safe to log; the secret never is.
        logger.warn?.(`[auth] ${JSON.stringify({ event: 'auth_failed', reason: v.code, token_id: /^vk_([0-9a-f]{16})_/.exec(presented)?.[1] ?? null, ip: req.ip, path: req.path })}`);
      }
      res.setHeader('WWW-Authenticate', `Bearer realm="verifier"${v.code === 'missing' ? '' : `, error="invalid_token"`}`);
      const code = v.code === 'missing' ? 'unauthenticated' : v.code === 'expired' ? 'token_expired' : 'invalid_token';
      return next(new ApiError(401, code, MESSAGES[v.code]));
    }
    req.auth = { ownerId: v.token.owner_id, scope: v.token.scope, tokenId: v.token.id, expiresAt: v.token.expires_at, label: v.token.label, mode };
    // Default scope by method: reading needs "read", anything else "write".
    const needed = ['GET', 'HEAD'].includes(req.method) ? 'read' : 'write';
    if (RANK[req.auth.scope] < RANK[needed]) return next(insufficient(needed));
    next();
  }

  const insufficient = (needed) => new ApiError(403, 'insufficient_scope', `This access token cannot do that (it needs "${needed}" access).`);

  /** Route guard for a higher scope than the method default (e.g. admin-only settings). */
  const requireScope = (needed) => (req, res, next) => {
    if (!req.auth) return next(new ApiError(401, 'unauthenticated', MESSAGES.missing));
    if (RANK[req.auth.scope] < RANK[needed]) return next(insufficient(needed));
    next();
  };

  return { mode, authenticate, requireScope };
}
