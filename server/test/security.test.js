/**
 * Access control (AUTH_MODE=token): authentication on every API route except /api/health, owner
 * isolation for jobs, folders, files and every CSV export, token scopes, invalid / expired / revoked
 * tokens, id validation, legacy ("local") data, information hygiene and rate limits.
 * Uses the real app and real tokens (no owner-header shortcut).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Papa from 'papaparse';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createFakeEngine } from './helpers/fakeEngine.js';

const quiet = { info() {}, warn() {}, error() {} };
const RUNNER = { pollMs: 5, verifyBackoffMs: [20, 20, 20], exportBackoffMs: [5, 5, 5], registryBackoffMs: 20, registryMaxBackoffMs: 40 };

async function startApp({ env = {}, dbFile = ':memory:', storageDir = mkdtempSync(join(tmpdir(), 'sec-')) } = {}) {
  const created = createApp(loadConfig({ AUTH_MODE: 'token', MOCK_STARTING_CREDITS: '50000', ...env }), {
    bulk: { engine: createFakeEngine(), dbFile, storageDir, logger: quiet, runner: RUNNER },
  });
  const server = await new Promise((r) => {
    const s = created.app.listen(0, () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function call(method, path, { token, body, headers = {}, raw = false } = {}) {
    const h = { 'x-verifier-mode': 'mock', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers };
    const res = await fetch(`${base}${path}`, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* CSV */
    }
    return { status: res.status, headers: res.headers, body: json, text: raw || !json ? text : undefined };
  }
  const tok = (ownerId, scope = 'write', extra = {}) => created.tokens.create({ ownerId, scope, ...extra }).token;
  return {
    created, call, tok,
    async close() {
      server.close();
      await created.bulk.close();
    },
  };
}

/** A folder + a completed (mock) job for `token`'s owner, with every id the tests need. */
async function ownedJob(t, token, { name = 'Mine', rows = ['a@example.com', 'invalid.b@example.com', 'c@example.com'] } = {}) {
  const f = await t.call('POST', '/verification-folders', { token, body: { folder_name: name } });
  assert.equal(f.status, 201, JSON.stringify(f.body));
  const imp = await t.call('POST', '/bulk-verification/import', { token, body: { filename: `${name}.csv`, content: ['email,name', ...rows.map((e, i) => `${e},N${i}`)].join('\n') } });
  assert.equal(imp.status, 201, JSON.stringify(imp.body));
  const j = await t.call('POST', '/bulk-verification/jobs', { token, body: { import_id: imp.body.import.import_id, batch_size: 100, destination_folder_id: f.body.folder.id, job_name: name } });
  assert.equal(j.status, 201, JSON.stringify(j.body));
  let job;
  for (let i = 0; i < 500; i++) {
    job = (await t.call('GET', `/bulk-verification/jobs/${j.body.job.id}`, { token })).body.job;
    if (job.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(job.status, 'completed');
  return {
    folderId: f.body.folder.id,
    importId: imp.body.import.import_id,
    job,
    jobFolderId: job.job_folder.id,
    batchId: job.batches[0].id,
    fileId: job.batches[0].output_file.id,
    allResultsId: job.files.find((x) => x.kind === 'all_results').id,
  };
}

// --------------------------------------------------------------------------- authentication

test('auth: every API route except /api/health needs a token (401 + WWW-Authenticate)', async () => {
  const t = await startApp();
  try {
    assert.equal((await t.call('GET', '/health')).status, 200);
    const routes = [
      ['GET', '/auth/session'], ['GET', '/status'], ['GET', '/account'], ['GET', '/providers'], ['POST', '/providers/switch'],
      ['POST', '/verify/single'], ['POST', '/verify/bulk'], ['GET', '/verify/bulk/cj_x'], ['GET', '/registry/stats'], ['GET', '/registry/records'],
      ['POST', '/mock/reset'], ['GET', '/diagnostics'], ['GET', '/verification-folders'], ['POST', '/verification-folders'],
      ['GET', '/bulk-verification/jobs'], ['POST', '/bulk-verification/import'], ['GET', '/bulk-verification/plan'],
      ['GET', '/bulk-verification/jobs/00000000-0000-4000-8000-000000000000/download'], ['GET', '/verification-files/00000000-0000-4000-8000-000000000000/download'],
      ['DELETE', '/verification-folders/00000000-0000-4000-8000-000000000000'], ['GET', '/no-such-route'],
    ];
    for (const [method, path] of routes) {
      const r = await t.call(method, path, { body: method === 'GET' ? undefined : {} });
      assert.equal(r.status, 401, `${method} ${path}`);
      assert.equal(r.body.error.code, 'unauthenticated', `${method} ${path}`);
      assert.match(r.headers.get('www-authenticate'), /^Bearer realm="verifier"$/);
    }
  } finally {
    await t.close();
  }
});

test('auth: malformed, unknown, wrong-secret, revoked and expired tokens are rejected without detail', async () => {
  const t = await startApp();
  try {
    const good = t.tok('alice');
    const [, id] = /^vk_([0-9a-f]{16})_/.exec(good);
    const revoked = t.tok('alice');
    t.created.tokens.revoke(/^vk_([0-9a-f]{16})_/.exec(revoked)[1]);
    const expired = t.tok('alice', 'write', { expiresAt: new Date(Date.now() - 1000).toISOString() });
    const cases = [
      ['garbage', 'invalid_token'],
      ['vk_0123_short', 'invalid_token'],
      [`vk_${'0'.repeat(16)}_${'A'.repeat(43)}`, 'invalid_token'], // unknown id
      [`vk_${id}_${'B'.repeat(43)}`, 'invalid_token'], // right id, wrong secret
      [`${good}x`, 'invalid_token'],
      [revoked, 'invalid_token'],
      [expired, 'token_expired'],
    ];
    for (const [token, code] of cases) {
      const r = await t.call('GET', '/verification-folders', { token });
      assert.equal(r.status, 401, token);
      assert.equal(r.body.error.code, code, token);
      assert.match(r.headers.get('www-authenticate'), /error="invalid_token"/);
      assert.doesNotMatch(JSON.stringify(r.body), /sha256|secret|sqlite|api_tokens/i);
    }
    // Lower-case scheme and the right token work; the session never echoes the token.
    const ok = await t.call('GET', '/auth/session', { headers: { authorization: `bearer ${good}` } });
    assert.equal(ok.status, 200);
    assert.deepEqual([ok.body.mode, ok.body.owner_id, ok.body.scope, ok.body.token.id], ['token', 'alice', 'write', id]);
    assert.ok(!JSON.stringify(ok.body).includes(good.split('_')[2]));
    // Only the hash is stored.
    const row = t.created.bulk.db.get('SELECT * FROM api_tokens WHERE id = ?', id);
    assert.ok(!Object.values(row).includes(good) && !Object.values(row).includes(good.split('_')[2]));
  } finally {
    await t.close();
  }
});

test('auth: scopes — read cannot change anything (403), write cannot use admin settings (403), admin can', async () => {
  const t = await startApp();
  try {
    const writer = t.tok('alice', 'write');
    const reader = t.tok('alice', 'read');
    const admin = t.tok('alice', 'admin');
    const mine = await ownedJob(t, writer);
    // read: views and downloads work
    assert.equal((await t.call('GET', `/bulk-verification/jobs/${mine.job.id}`, { token: reader })).status, 200);
    assert.equal((await t.call('GET', `/bulk-verification/jobs/${mine.job.id}/download/verified-only`, { token: reader })).status, 200);
    // read: no changes
    for (const [method, path, body] of [
      ['POST', '/verification-folders', { folder_name: 'X' }],
      ['PATCH', `/verification-folders/${mine.folderId}`, { folder_name: 'Y' }],
      ['DELETE', `/verification-folders/${mine.folderId}?recursive=true`],
      ['PATCH', `/bulk-verification/jobs/${mine.job.id}`, { display_name: 'Z' }],
      ['POST', `/bulk-verification/jobs/${mine.job.id}/resume`, {}],
      ['DELETE', `/verification-files/${mine.fileId}`],
      ['POST', '/verify/single', { email: 'x@example.com' }],
    ]) {
      const r = await t.call(method, path, { token: reader, body });
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.equal(r.body.error.code, 'insufficient_scope');
    }
    // write: no instance-wide settings or shared registry data
    for (const [method, path, body] of [['POST', '/providers/switch', { provider: 'neverbounce' }], ['POST', '/mock/reset', {}], ['GET', '/registry/records'], ['POST', '/registry/lookup', { emails: ['a@b.co'] }], ['GET', '/diagnostics']]) {
      const r = await t.call(method, path, { token: writer, body });
      assert.equal(r.status, 403, `${method} ${path}`);
    }
    // Authorised (the switch itself may be refused when the provider has no key in this test setup).
    assert.ok(![401, 403].includes((await t.call('POST', '/providers/switch', { token: admin, body: { provider: 'millionverifier' } })).status));
    assert.equal((await t.call('POST', '/mock/reset', { token: admin, body: {} })).status, 200);
    const diag = await t.call('GET', '/diagnostics', { token: admin });
    assert.equal(diag.status, 200);
    // No absolute server paths in diagnostics.
    assert.equal(diag.body.bulk.storageDir, undefined);
    assert.equal(diag.body.bulk.database.file, ':memory:');
    assert.doesNotMatch(JSON.stringify(diag.body), /[A-Za-z]:\\\\|\/tmp\/|\/home\//);
    // Nothing changed by the refused requests.
    const after = (await t.call('GET', `/bulk-verification/jobs/${mine.job.id}`, { token: reader })).body.job;
    assert.equal(after.display_name, 'Mine');
  } finally {
    await t.close();
  }
});

// --------------------------------------------------------------------------- ownership

test('ownership: the owner manages their own job, folder, files and every export', async () => {
  const t = await startApp();
  try {
    const alice = t.tok('alice');
    const mine = await ownedJob(t, alice);
    const list = (await t.call('GET', '/bulk-verification/jobs', { token: alice })).body;
    assert.deepEqual(list.jobs.map((j) => j.id), [mine.job.id]);
    assert.equal((await t.call('PATCH', `/bulk-verification/jobs/${mine.job.id}`, { token: alice, body: { display_name: 'Renamed' } })).status, 200);
    for (const path of [
      `/bulk-verification/jobs/${mine.job.id}/download`,
      `/bulk-verification/jobs/${mine.job.id}/batches/${mine.batchId}/download`,
      `/bulk-verification/jobs/${mine.job.id}/download/verified-only`,
      `/verification-files/${mine.fileId}/download`,
      `/verification-folders/${mine.folderId}/download/verified-only`,
    ]) {
      const r = await t.call('GET', path, { token: alice, raw: true });
      assert.equal(r.status, 200, path);
      assert.match(r.headers.get('content-type'), /text\/csv/);
    }
    // Verified-only and combined folder exports are intact (valid rows only; source_job column).
    const combined = Papa.parse((await t.call('GET', `/verification-folders/${mine.folderId}/download/verified-only`, { token: alice, raw: true })).text.replace(/^﻿/, ''), { header: true, skipEmptyLines: true });
    assert.deepEqual(combined.data.map((r) => [r.email, r.verification_status, r.source_job]), [['a@example.com', 'valid', 'Renamed'], ['c@example.com', 'valid', 'Renamed']]);
    const jobOnly = Papa.parse((await t.call('GET', `/bulk-verification/jobs/${mine.job.id}/download/verified-only`, { token: alice, raw: true })).text.replace(/^﻿/, ''), { header: true, skipEmptyLines: true });
    assert.deepEqual(jobOnly.data.map((r) => r.email), ['a@example.com', 'c@example.com']);
    assert.equal((await t.call('PATCH', `/verification-folders/${mine.folderId}`, { token: alice, body: { folder_name: 'Mine 2' } })).status, 200);
    assert.equal((await t.call('DELETE', `/verification-folders/${mine.folderId}?recursive=true`, { token: alice })).status, 200);
    assert.equal((await t.call('GET', `/bulk-verification/jobs/${mine.job.id}`, { token: alice })).body.job.status, 'completed', 'job history kept');
  } finally {
    await t.close();
  }
});

test('ownership: user B can neither see, export, resume, change nor delete anything of user A (404, nothing changes)', async () => {
  const t = await startApp();
  try {
    const alice = t.tok('alice');
    const bob = t.tok('bob');
    const bobAdmin = t.tok('bob', 'admin'); // even an admin token is scoped to its own owner's data
    const a = await ownedJob(t, alice);
    const snapshot = () => JSON.stringify(t.created.bulk.db.all("SELECT id, status, display_name, owner_id FROM bulk_verification_jobs UNION ALL SELECT id, folder_name, deleted_at, owner_id FROM verification_folders UNION ALL SELECT id, file_name, storage_key, owner_id FROM verification_files ORDER BY 1"));
    const before = snapshot();

    const attempts = [
      ['GET', `/bulk-verification/jobs/${a.job.id}`],
      ['GET', `/bulk-verification/jobs/${a.job.id}/progress`],
      ['GET', `/bulk-verification/jobs/${a.job.id}/batches/${a.batchId}`],
      ['PATCH', `/bulk-verification/jobs/${a.job.id}`, { display_name: 'Hijacked' }],
      ['POST', `/bulk-verification/jobs/${a.job.id}/start`, {}],
      ['POST', `/bulk-verification/jobs/${a.job.id}/pause`, {}],
      ['POST', `/bulk-verification/jobs/${a.job.id}/resume`, {}],
      ['POST', `/bulk-verification/jobs/${a.job.id}/cancel`, {}],
      ['POST', `/bulk-verification/jobs/${a.job.id}/batches/${a.batchId}/retry`, {}],
      ['POST', `/bulk-verification/jobs/${a.job.id}/registry-sync/retry`, {}],
      ['GET', `/bulk-verification/jobs/${a.job.id}/download`],
      ['GET', `/bulk-verification/jobs/${a.job.id}/batches/${a.batchId}/download`],
      ['GET', `/bulk-verification/jobs/${a.job.id}/download/verified-only`],
      ['GET', `/bulk-verification/imports/${a.importId}`],
      ['PUT', `/bulk-verification/imports/${a.importId}`, { email_column: 'email' }],
      ['GET', `/verification-folders/${a.folderId}`],
      ['GET', `/verification-folders/${a.jobFolderId}`],
      ['GET', `/verification-folders/${a.folderId}/delete-check`],
      ['GET', `/verification-folders/${a.folderId}/download/verified-only`],
      ['PATCH', `/verification-folders/${a.folderId}`, { folder_name: 'Hijacked' }],
      ['DELETE', `/verification-folders/${a.folderId}?recursive=true`],
      ['DELETE', `/verification-folders/${a.jobFolderId}?recursive=true`],
      ['GET', `/verification-files/${a.fileId}/download`],
      ['GET', `/verification-files/${a.allResultsId}/download`],
      ['PATCH', `/verification-files/${a.fileId}`, { file_name: 'mine.csv' }],
      ['DELETE', `/verification-files/${a.fileId}`],
      // A's folder as the parent of a new folder, or as the destination of B's job.
      ['POST', '/verification-folders', { folder_name: 'Inside', parent_folder_id: a.folderId }],
    ];
    for (const token of [bob, bobAdmin]) {
      for (const [method, path, body] of attempts) {
        const r = await t.call(method, path, { token, body });
        assert.equal(r.status, 404, `${method} ${path}`);
        assert.equal(r.body.success, false);
        assert.ok(!r.text?.includes('a@example.com'), 'no lead data in the error');
      }
    }
    const imp = await t.call('POST', '/bulk-verification/import', { token: bob, body: { filename: 'b.csv', content: 'email\nz@example.com' } });
    const steal = await t.call('POST', '/bulk-verification/jobs', { token: bob, body: { import_id: imp.body.import.import_id, batch_size: 100, destination_folder_id: a.folderId } });
    assert.equal(steal.status, 422);
    assert.equal(steal.body.error.code, 'invalid_destination_folder');
    const reuse = await t.call('POST', '/bulk-verification/jobs', { token: bob, body: { import_id: a.importId, batch_size: 100, destination_folder_id: a.folderId } });
    assert.equal(reuse.status, 404, "A's import cannot be used by B");
    // Lists are owner-scoped.
    assert.deepEqual((await t.call('GET', '/bulk-verification/jobs', { token: bob })).body.jobs, []);
    assert.deepEqual((await t.call('GET', '/verification-folders', { token: bob })).body.folders, []);
    assert.equal(snapshot(), before, "A's jobs, folders and files are unchanged");
    assert.equal((await t.call('GET', `/bulk-verification/jobs/${a.job.id}/download/verified-only`, { token: alice })).status, 200, 'A still has access');
  } finally {
    await t.close();
  }
});

test('ownership: engine jobs from POST /api/verify/bulk are readable only by their creator', async () => {
  const t = await startApp();
  try {
    const alice = t.tok('alice');
    const bob = t.tok('bob');
    const created = await t.call('POST', '/verify/bulk', { token: alice, body: { emails: ['a@corp.com', 'b@corp.com'], filename: 'x.csv' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.jobId;
    assert.equal((await t.call('GET', `/verify/bulk/${id}`, { token: alice })).status, 200);
    assert.equal((await t.call('GET', `/verify/bulk/${id}`, { token: bob })).status, 404);
    assert.equal((await t.call('GET', `/verify/bulk/${id}/results`, { token: bob })).status, 404);
    // The same list from another owner never returns A's job (no cross-owner de-duplication).
    const fromBob = await t.call('POST', '/verify/bulk', { token: bob, body: { emails: ['a@corp.com', 'b@corp.com'], filename: 'x.csv' } });
    assert.notEqual(fromBob.body.jobId, id);
    for (const bad of ['..%2F..%2Fetc', 'cj_unknown', '%00']) assert.equal((await t.call('GET', `/verify/bulk/${bad}`, { token: alice })).status, 404, bad);
  } finally {
    await t.close();
  }
});

test('validation: malformed and path-like ids are rejected as not found before any lookup', async () => {
  const t = await startApp();
  try {
    const alice = t.tok('alice');
    const a = await ownedJob(t, alice);
    for (const path of [
      '/bulk-verification/jobs/1',
      '/bulk-verification/jobs/..%2F..%2Fetc%2Fpasswd',
      `/bulk-verification/jobs/${a.job.id}%2F..`,
      `/bulk-verification/jobs/${a.job.id}/batches/not-a-uuid/download`,
      '/verification-files/..%2F..%2Fstorage%2Fbulk-files/download',
      "/verification-folders/1'%20OR%20'1'%3D'1",
      '/bulk-verification/imports/%2e%2e',
      `/verification-files/${a.fileId.toUpperCase()}x/download`,
    ]) {
      const r = await t.call('GET', path, { token: alice });
      assert.equal(r.status, 404, path);
      assert.doesNotMatch(JSON.stringify(r.body), /SQLITE|sqlite|stack|\/tmp|[A-Za-z]:\\/);
    }
    // Download names never carry path separators, even from a renamed file.
    assert.equal((await t.call('PATCH', `/verification-files/${a.fileId}`, { token: alice, body: { file_name: '../../x' } })).status, 422);
    const r = await t.call('GET', `/bulk-verification/jobs/${a.job.id}/download`, { token: alice, raw: true });
    assert.doesNotMatch(r.headers.get('content-disposition'), /[\\/]/);
  } finally {
    await t.close();
  }
});

// --------------------------------------------------------------------------- legacy data

test('legacy: records created before access control (owner "local") stay with a "local" token, invisible to others', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sec-legacy-'));
  const dbFile = join(dir, 'db.sqlite');
  const storageDir = join(dir, 'files');
  // 1) The deployed behaviour: no authentication, everything owned by "local".
  const old = await startApp({ env: { AUTH_MODE: 'off' }, dbFile, storageDir });
  let legacy;
  try {
    legacy = await ownedJob(old, null, { name: 'Legacy' });
    assert.equal(old.created.bulk.db.get('SELECT owner_id FROM bulk_verification_jobs WHERE id = ?', legacy.job.id).owner_id, 'local');
    assert.equal((await old.call('GET', '/auth/session')).body.mode, 'off');
  } finally {
    await old.close();
  }
  // 2) Same database, access control on.
  const t = await startApp({ dbFile, storageDir });
  try {
    assert.deepEqual(t.created.tokens.owners().map((o) => [o.owner_id, o.jobs]), [['local', 1]]);
    const local = t.tok('local');
    const other = t.tok('alice');
    assert.equal((await t.call('GET', '/bulk-verification/jobs')).status, 401);
    const j = await t.call('GET', `/bulk-verification/jobs/${legacy.job.id}`, { token: local });
    assert.equal(j.status, 200);
    assert.equal(j.body.job.counts.verified, 3);
    for (const path of [`/bulk-verification/jobs/${legacy.job.id}/download`, `/bulk-verification/jobs/${legacy.job.id}/download/verified-only`, `/verification-folders/${legacy.folderId}/download/verified-only`, `/verification-files/${legacy.fileId}/download`]) {
      assert.equal((await t.call('GET', path, { token: local })).status, 200, path);
      assert.equal((await t.call('GET', path, { token: other })).status, 404, path);
    }
  } finally {
    await t.close();
  }
});

// --------------------------------------------------------------------------- rate limits

test('rate limits: downloads and changes per owner (429 + Retry-After); other owners unaffected', async () => {
  const t = await startApp({ env: { RATE_LIMIT_DOWNLOADS_PER_MINUTE: '3', RATE_LIMIT_WRITES_PER_MINUTE: '30' } });
  try {
    const alice = t.tok('alice');
    const bob = t.tok('bob');
    const a = await ownedJob(t, alice);
    const b = await ownedJob(t, bob, { name: 'Bobs' });
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await t.call('GET', `/bulk-verification/jobs/${a.job.id}/download/verified-only`, { token: alice })).status);
    assert.deepEqual(codes, [200, 200, 200, 429, 429]);
    const limited = await t.call('GET', `/verification-files/${a.fileId}/download`, { token: alice });
    assert.equal(limited.body.error.code, 'rate_limited');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    assert.equal((await t.call('GET', `/bulk-verification/jobs/${b.job.id}/download`, { token: bob })).status, 200, 'per owner');
    assert.equal((await t.call('GET', `/bulk-verification/jobs/${a.job.id}`, { token: alice })).status, 200, 'reads are not download-limited');
  } finally {
    await t.close();
  }
  const w = await startApp({ env: { RATE_LIMIT_WRITES_PER_MINUTE: '5' } });
  try {
    const alice = w.tok('alice');
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await w.call('POST', '/verification-folders', { token: alice, body: { folder_name: `F${i}` } })).status);
    assert.deepEqual(codes, [201, 201, 201, 201, 201, 429, 429]);
    assert.equal((await w.call('GET', '/verification-folders', { token: alice })).body.folders.length, 5);
  } finally {
    await w.close();
  }
});

test('rate limits: repeated failed sign-ins from one address are blocked (429), other addresses are not', async () => {
  const t = await startApp({ env: { AUTH_FAILURE_LIMIT: '5' } });
  try {
    const good = t.tok('alice');
    const from = (ip) => ({ 'x-forwarded-for': ip }); // nginx on the same host (TRUST_PROXY=loopback)
    const codes = [];
    for (let i = 0; i < 8; i++) assert.equal((await t.call('GET', '/verification-folders', { headers: from('203.0.113.7') })).status, 401, 'no token: not counted');
    for (let i = 0; i < 5; i++) codes.push((await t.call('GET', '/verification-folders', { token: `vk_${'1'.repeat(16)}_${'x'.repeat(43)}`, headers: from('203.0.113.7') })).status);
    assert.deepEqual(codes, [401, 401, 401, 401, 401]);
    const blocked = await t.call('GET', '/verification-folders', { token: good, headers: from('203.0.113.7') });
    assert.equal(blocked.status, 429, 'even a valid token waits once the address is blocked');
    assert.equal(blocked.body.error.code, 'auth_rate_limited');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await t.call('GET', '/verification-folders', { token: good, headers: from('198.51.100.9') })).status, 200, 'another address');
  } finally {
    await t.close();
  }
});
