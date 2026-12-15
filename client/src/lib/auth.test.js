import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authHeader, clearToken, getToken, normalizeTokenInput, notifyAuthRequired, onAuthRequired, setToken } from './auth.js';

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), size: () => m.size };
}
const TOKEN = `vk_0123456789abcdef_${'A'.repeat(43)}`;

test('auth: session-only by default, localStorage only when remembered; sign-out clears both', () => {
  const env = { localStorage: memoryStorage(), sessionStorage: memoryStorage() };
  assert.equal(getToken(env), null);
  assert.deepEqual(authHeader(env), {});
  setToken(TOKEN, {}, env);
  assert.equal(env.sessionStorage.size(), 1);
  assert.equal(env.localStorage.size(), 0);
  assert.deepEqual(authHeader(env), { Authorization: `Bearer ${TOKEN}` });
  setToken(TOKEN, { remember: true }, env);
  assert.equal(env.sessionStorage.size(), 0, 'switching storage does not leave a copy behind');
  assert.equal(env.localStorage.size(), 1);
  clearToken(env);
  assert.equal(getToken(env), null);
});

test('auth: token input is checked for shape only; whitespace trimmed; junk rejected', () => {
  assert.deepEqual(normalizeTokenInput(`  ${TOKEN}\n`), { token: TOKEN, error: null });
  for (const bad of ['', '   ', 'abc', `${TOKEN}x`, TOKEN.replace('vk_', 'xx_'), 'vk_short_secret', 'Bearer ' + TOKEN]) {
    assert.equal(normalizeTokenInput(bad).token, null, bad);
  }
});

test('auth: 401 notifications reach every listener until unsubscribed', () => {
  const seen = [];
  const off = onAuthRequired((c) => seen.push(c));
  notifyAuthRequired('token_expired');
  off();
  notifyAuthRequired('invalid_token');
  assert.deepEqual(seen, ['token_expired']);
});

test('auth: blocked storage never throws', () => {
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  const env = { localStorage: broken, sessionStorage: broken };
  assert.doesNotThrow(() => setToken(TOKEN, {}, env));
  assert.equal(getToken(env), null);
  assert.doesNotThrow(() => clearToken(env));
});
