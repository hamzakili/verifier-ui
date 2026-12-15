/**
 * Access token for the verifier API (sent as "Authorization: Bearer <token>").
 * "Remember on this device" keeps it in localStorage; otherwise it lives in sessionStorage and is
 * gone when the browser tab closes. The token is never put in URLs, logs or the page.
 */
const KEY = 'verifier.accessToken';
const TOKEN_SHAPE = /^vk_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/;
const listeners = new Set();

const stores = (env) => [env.localStorage, env.sessionStorage].filter(Boolean);

export function getToken(env = globalThis) {
  for (const s of stores(env)) {
    try {
      const v = s.getItem(KEY);
      if (v) return v;
    } catch {
      /* storage blocked */
    }
  }
  return null;
}

export function setToken(token, { remember = false } = {}, env = globalThis) {
  clearToken(env);
  const target = remember ? env.localStorage : env.sessionStorage;
  try {
    target?.setItem(KEY, token);
  } catch {
    /* storage blocked: the token works until the page reloads */
  }
}

export function clearToken(env = globalThis) {
  for (const s of stores(env)) {
    try {
      s.removeItem(KEY);
    } catch {
      /* ignore */
    }
  }
}

/** Checks the shape only (the server decides whether it is valid). Surrounding spaces are removed. */
export function normalizeTokenInput(raw) {
  const t = String(raw ?? '').trim();
  if (!t) return { token: null, error: 'Paste your access token.' };
  if (!TOKEN_SHAPE.test(t)) return { token: null, error: 'That does not look like an access token (it starts with "vk_").' };
  return { token: t, error: null };
}

export function authHeader(env = globalThis) {
  const t = getToken(env);
  return t ? { Authorization: `Bearer ${t}` } : {};
}

/** The API answered 401: the token is missing, invalid, revoked or expired. */
export function notifyAuthRequired(reason) {
  for (const fn of listeners) fn(reason);
}

export function onAuthRequired(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
