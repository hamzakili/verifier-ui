/**
 * Reliability: concurrency limits, provider failure handling (monitor_pending, 429/5xx, timeouts,
 * auth / credits, dead provider jobs), restart recovery, durable registry synchronisation, SQLite
 * behaviour, lifecycle integrity and large / invalid files.
 *
 * Every provider and registry response is simulated (fetch stubs, fake engine, in-memory store):
 * no real credits are used. Each test uses its own database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Papa from 'papaparse';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createCentralVerification } from '../src/central.js';
import { createMillionVerifierAdapter } from '../src/providers/millionverifier.js';
import { createSaveQueue } from '../src/services/registrySaveQueue.js';
import { createRegistryJournal } from '../src/bulk/registryJournal.js';
import { openBulkDatabase } from '../src/bulk/db.js';
import { parseLeadsCsv } from '../src/bulk/importer.js';
import { classifyError } from '../src/bulk/runner.js';
import { ApiError, backoffDelay, classifyProviderError, classifySqliteError, parseRetryAfter, redact } from '../src/errors.js';
import { createFakeEngine } from './helpers/fakeEngine.js';
import { leadsCsv } from './helpers/leads.js';

const quiet = { info() {}, warn() {}, error() {} };
const LIVE = { MILLIONVERIFIER_API_KEY: 'TESTKEY_mv_rel', NEVERBOUNCE_API_KEY: 'private_TESTrel' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const finished = (j) => ['completed', 'completed_with_errors', 'failed', 'cancelled', 'paused'].includes(j.status);

/** Real HTTP app. engine: fake engine, or null for the real engine (central) + real provider adapters. */
async function startApp({ engine = createFakeEngine(), env = LIVE, dbFile = ':memory:', storageDir, runner = {}, store, centralTiming } = {}) {
  const dir = storageDir ?? mkdtempSync(join(tmpdir(), 'bulk-rel-'));
  const created = createApp(loadConfig({ MOCK_STARTING_CREDITS: '100000', ...env }), {
    ...(store !== undefined ? { store } : {}),
    centralTiming: { pollMs: 5, monitorMaxBackoffMs: 20, ...(centralTiming || {}) },
    bulk: {
      engine: engine ?? undefined,
      dbFile,
      storageDir: dir,
      resolveOwner: (req) => req.get('x-owner') ?? 'alice',
      logger: quiet,
      runner: { pollMs: 5, verifyBackoffMs: [20, 20, 20], exportBackoffMs: [5, 5, 5], monitorMaxBackoffMs: 20, registryBackoffMs: 20, registryMaxBackoffMs: 40, ...runner },
    },
  });
  const server = await new Promise((r) => {
    const s = created.app.listen(0, () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const realFetch = globalThis.__realFetch || globalThis.fetch;
  async function call(method, path, body, { owner = 'a', mode = 'live', raw = false } = {}) {
    const res = await realFetch(`${base}${path}`, {
      method,
      headers: { 'x-verifier-mode': mode, 'x-owner': owner, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (raw) return { status: res.status, text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer()) };
    return { status: res.status, body: await res.json() };
  }
  const api = { get: (p, o) => call('GET', p, null, o), post: (p, b, o) => call('POST', p, b ?? {}, o), raw: (p, o) => call('GET', p, null, { ...o, raw: true }) };
  async function newJob(owner = 'alice', { n = 150, batch = 100, prefix = owner, csv, extra = {}, mode = 'live' } = {}) {
    const f = await api.post('/verification-folders', { folder_name: `Dest ${owner} ${Math.random().toString(36).slice(2, 7)}` }, { owner });
    assert.equal(f.status, 201, JSON.stringify(f.body));
    const imp = await api.post('/bulk-verification/import', { filename: `${owner}.csv`, content: csv ?? leadsCsv(n, { row: (i) => `N ${i},${prefix}${i}@example.com,Co` }) }, { owner });
    assert.equal(imp.status, 201, JSON.stringify(imp.body));
    const r = await api.post('/bulk-verification/jobs', { import_id: imp.body.import.import_id, batch_size: batch, destination_folder_id: f.body.folder.id, job_name: `${owner}-job`, ...extra }, { owner, mode });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { ...r.body.job, owner };
  }
  const job = async (j) => (await api.get(`/bulk-verification/jobs/${j.id}/progress`, { owner: j.owner })).body.job;
  async function waitFor(j, pred, timeout = 15_000) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      last = await job(j);
      assert.ok(last.progress.percent <= 100, 'progress never exceeds 100%');
      if (pred(last)) return last;
      await sleep(10);
    }
    throw new Error(`timed out; last: ${JSON.stringify({ status: last?.status, error: last?.error_message, batches: last?.batches?.map((b) => [b.status, b.error_message]) })}`);
  }
  return {
    api, engine, bulk: created.bulk, central: created.central, newJob, job, waitFor,
    async close() {
      server.close();
      created.central.shutdown?.();
      await created.bulk.close();
    },
  };
}

/**
 * MillionVerifier bulk API double (fetch level). behaviour.fileinfo(id, callNo, emails) may return a
 * Response to override the default ("finished"); every call is counted.
 */
function installMillionVerifier(behaviour = {}) {
  const realFetch = globalThis.__realFetch || globalThis.fetch;
  globalThis.__realFetch = realFetch;
  const files = new Map();
  const infoCalls = new Map();
  let seq = 900;
  const calls = { upload: 0, fileinfo: 0, download: 0 };
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === 'bulkapi.millionverifier.com') {
      if (u.pathname.endsWith('/upload')) {
        calls.upload += 1;
        const emails = Papa.parse(await init.body.get('file_contents').text(), { header: true, skipEmptyLines: true }).data.map((r) => r.email);
        const id = String(++seq);
        files.set(id, emails);
        return Response.json({ file_id: id, status: 'in_queue_to_start', error: '' });
      }
      const id = u.searchParams.get('file_id');
      const emails = files.get(id);
      if (u.pathname.endsWith('/fileinfo')) {
        calls.fileinfo += 1;
        const n = (infoCalls.get(id) || 0) + 1;
        infoCalls.set(id, n);
        const custom = behaviour.fileinfo?.(id, n, emails);
        if (custom) return custom;
        if (!emails) return Response.json({ error: 'file_not_found' });
        return Response.json({ file_id: id, status: 'finished', percent: 100, total_rows: emails.length, verified: emails.length, credit: emails.length, ok: emails.length, error: '' });
      }
      if (u.pathname.endsWith('/download')) {
        calls.download += 1;
        const n = (infoCalls.get(`dl:${id}`) || 0) + 1;
        infoCalls.set(`dl:${id}`, n);
        const custom = behaviour.download?.(id, n, emails);
        if (custom) return custom;
        return new Response(Papa.unparse({ fields: ['email', 'result', 'free', 'role'], data: emails.map((e) => [e, 'ok', 'no', 'no']) }), { headers: { 'content-type': 'text/csv' } });
      }
    }
    if (u.hostname === 'api.millionverifier.com' && u.pathname.endsWith('/credits')) return Response.json({ credits: 1000, bulk_credits: 0, renewing_credits: 0, plan: 1 });
    return realFetch(url, init);
  };
  return { files, calls, restore: () => (globalThis.fetch = realFetch) };
}
const mvError = (error, status = 200) => Response.json({ error }, { status });
const mvStatus = (id, status, emails) => Response.json({ file_id: id, status, percent: 50, total_rows: emails.length, verified: 0, credit: 0, error: '' });

/** In-memory Email Registry (the store interface used by central), with injectable save failures. */
function memoryStore() {
  const records = new Map();
  const state = { saveFails: null, saves: 0, lookups: 0, lookupFails: null };
  return {
    records,
    state,
    async lookup(emails) {
      state.lookups += 1;
      const e = state.lookupFails?.();
      if (e) throw e;
      const found = new Map();
      for (const x of emails) if (records.has(x.toLowerCase())) found.set(x.toLowerCase(), records.get(x.toLowerCase()));
      return { found, missing: emails.filter((x) => !records.has(x.toLowerCase())), invalid: [] };
    },
    async save(payload) {
      state.saves += 1;
      const e = state.saveFails?.(payload);
      if (e) throw e;
      const rec = { id: records.size + 1, ...payload, verified_at: new Date().toISOString() };
      records.set(payload.email, rec);
      return { record: rec, created: true };
    },
    async health() {
      return { connected: true, reachable: true, tableExists: true, error: null, stats: { total: records.size } };
    },
    async stats() {
      return { total: records.size };
    },
  };
}
const regErr = (code, extra = {}) => Object.assign(new ApiError(code === 'registry_rate_limited' ? 429 : code === 'registry_validation' ? 422 : 503, code, code), extra);

// =============================================================================== concurrency

test('concurrency: with 3 slots, three jobs run at once and the 4th waits; nothing runs twice', async () => {
  const engine = createFakeEngine();
  const held = new Set(['a', 'b', 'c', 'd']);
  engine.state.holdIf = (j) => [...held].some((o) => j.filename?.startsWith(`${o}-job`));
  const t = await startApp({ engine, runner: { maxConcurrentJobs: 3 } });
  try {
    const jobs = [];
    for (const o of ['a', 'b', 'c', 'd']) jobs.push(await t.newJob(o));
    await t.waitFor(jobs[2], (x) => x.batches[0].status === 'processing');
    await sleep(100);
    assert.equal(engine.state.active.size, 3, 'exactly three provider jobs in flight');
    assert.equal(t.bulk.runner.runningJobs().length, 3);
    const fourth = await t.job(jobs[3]);
    assert.equal(fourth.status, 'queued', 'the 4th job waits for a slot');
    assert.equal(fourth.batches[0].status, 'pending');

    // Repeated enqueue / sweep never starts a second loop for the same job.
    for (const j of jobs) {
      t.bulk.runner.enqueue(j.id);
      t.bulk.runner.enqueue(j.id);
    }
    t.bulk.runner.sweep();
    assert.equal(t.bulk.runner.runningJobs().length, 3);

    held.clear();
    for (const j of jobs) assert.equal((await t.waitFor(j, finished)).status, 'completed');
    assert.equal(engine.state.maxActive, 3, 'the limit was never exceeded');
    const creates = engine.state.calls.filter((c) => c.type === 'create').map((c) => c.filename);
    assert.equal(creates.length, 8, '4 jobs x 2 batches');
    assert.equal(new Set(creates).size, 8, 'no batch submitted twice');
    assert.equal(t.bulk.runner.stats().running, 0, 'every slot released');
  } finally {
    await t.close();
  }
});

test('concurrency: a crashed job loop (SQLITE_BUSY while claiming) is re-queued and completes; other jobs unaffected', async () => {
  const engine = createFakeEngine();
  const t = await startApp({ engine, runner: { leaseMs: 300 } });
  try {
    const realTx = t.bulk.db.tx;
    let thrown = 0;
    t.bulk.db.tx = (fn) => {
      if (thrown === 0 && new Error().stack.includes('claimNext')) {
        thrown += 1;
        throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
      }
      return realTx(fn);
    };
    const [a, b] = [await t.newJob('a'), await t.newJob('b')];
    for (const j of [a, b]) assert.equal((await t.waitFor(j, finished)).status, 'completed');
    assert.equal(thrown, 1);
    assert.equal(t.bulk.runner.stats().crashes, 1);
    t.bulk.db.tx = realTx;
  } finally {
    await t.close();
  }
});

test('lifecycle: a completed job never executes again, even if it is queued by mistake', async () => {
  const engine = createFakeEngine();
  const t = await startApp({ engine });
  try {
    const j = await t.newJob('a');
    await t.waitFor(j, (x) => x.status === 'completed');
    const before = engine.state.calls.length;
    t.bulk.runner.enqueue(j.id);
    t.bulk.runner.sweep();
    await t.bulk.runner.idle();
    assert.equal(engine.state.calls.length, before);
    assert.equal((await t.job(j)).status, 'completed');
  } finally {
    await t.close();
  }
});

// =============================================================================== classification

test('provider errors: MillionVerifier responses are classified (429/500/502/503, timeout, monitor_pending, key, credits, unknown file, malformed)', async () => {
  const adapter = (fetchImpl) => createMillionVerifierAdapter({ apiKey: 'SECRETKEY', apiUrl: 'https://api.millionverifier.com/api/v3/', bulkApiUrl: 'https://bulkapi.millionverifier.com/bulkapi/v2/', fetchImpl });
  const failWith = async (fetchImpl, fn = (a) => a.jobStatus('1')) => {
    try {
      await fn(adapter(fetchImpl));
    } catch (err) {
      return err;
    }
    throw new Error('expected a failure');
  };
  const cases = [
    [() => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } }), 'rate_limited', true, (e) => assert.equal(e.retryAfterMs, 7000)],
    [() => new Response('oops', { status: 500 }), 'server', true],
    [() => new Response('bad gateway', { status: 502 }), 'server', true, (e) => assert.equal(e.requestSent, 'unknown')],
    [() => new Response('unavailable', { status: 503 }), 'server', true],
    [() => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), 'timeout', true],
    [() => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })), 'network', true],
    [() => mvError('monitor_pending'), 'monitor_pending', true, (e) => assert.doesNotMatch(e.message, /switch to NeverBounce/)],
    [() => mvError('Invalid API key'), 'auth', false],
    [() => mvError('Insufficient credits'), 'insufficient_credits', false],
    [() => mvError('file_not_found'), 'invalid_job', false],
    [() => new Response('<html>proxy</html>', { status: 200, headers: { 'content-type': 'text/html' } }), 'malformed', true],
  ];
  for (const [respond, category, transient, extra] of cases) {
    const err = await failWith(async () => respond());
    const c = classifyProviderError(err);
    assert.equal(c.category, category, `${err.code}: ${err.message}`);
    assert.equal(c.transient, transient, category);
    assert.ok(!err.message.includes('SECRETKEY'), 'the key never appears in an error');
    extra?.(err);
  }
  // An upload answered 200 without a file id may have created the file: never re-uploaded blindly.
  const noId = await failWith(async () => Response.json({ status: 'ok' }), (a) => a.createJob([{ id: '0', email: 'x@y.com' }], 'f.csv'));
  assert.equal(noId.requestSent, 'unknown');
});

test('helpers: back-off grows exponentially with jitter and honours Retry-After; credentials are redacted', () => {
  const fixed = (r) => () => r;
  assert.equal(backoffDelay(1, { baseMs: 1000, maxMs: 60_000, random: fixed(1) }), 1000);
  assert.equal(backoffDelay(1, { baseMs: 1000, maxMs: 60_000, random: fixed(0) }), 500);
  assert.equal(backoffDelay(4, { baseMs: 1000, maxMs: 60_000, random: fixed(1) }), 8000);
  assert.equal(backoffDelay(20, { baseMs: 1000, maxMs: 60_000, random: fixed(1) }), 60_000, 'capped');
  assert.equal(backoffDelay(1, { baseMs: 1000, retryAfterMs: 30_000, random: fixed(0) }), 30_000, 'Retry-After wins');
  assert.equal(parseRetryAfter('12'), 12_000);
  assert.equal(parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) > 3000, true);
  assert.equal(parseRetryAfter('999999'), 15 * 60_000, 'capped at 15 min');
  assert.equal(parseRetryAfter('soon'), null);
  assert.equal(redact('GET https://x/fileinfo?key=ABC123&file_id=9 Bearer tok.en'), 'GET https://x/fileinfo?key=***&file_id=9 Bearer ***');
  // Runner kinds keep their meaning (and registry problems get their own kind / budget).
  assert.deepEqual(classifyError(regErr('registry_unavailable')).kind, 'registry');
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'submission_unconfirmed', status: 502 })).transient, false);
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'provider_job_failed' })).transient, false);
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'job_not_found', status: 404 })).kind, 'queue');
});

// =============================================================================== engine monitoring

function engineHarness({ statuses, store = memoryStore(), timing = {} }) {
  const calls = { create: 0, status: 0, results: 0 };
  const adapter = {
    async createJob() {
      calls.create += 1;
      return 'F1';
    },
    async jobStatus() {
      calls.status += 1;
      const s = statuses(calls.status);
      if (s instanceof Error) throw s;
      return { rawStatus: s, stage: { finished: 'complete', in_progress: 'verifying', paused: 'failed', canceled: 'failed' }[s] || 'queued', processed: 0, counts: {}, failureReason: s === 'paused' ? 'paused at provider' : null };
    },
    async jobResults() {
      calls.results += 1;
      return { results: [{ email: 'a@x.com', result: 'valid', flags: [] }, { email: 'b@x.com', result: 'invalid', flags: [] }], creditsUsed: 2 };
    },
    async getCredits() {
      return { creditsRemaining: 10 };
    },
  };
  const service = { resolve: () => ({ provider: 'millionverifier', mode: 'live', adapter }), adapterFor: () => adapter };
  const central = createCentralVerification({ service, store, timing: { pollMs: 5, monitorMaxBackoffMs: 10, ...timing } });
  return { central, calls, store };
}
async function settleEngine(central, jobId, timeout = 5000) {
  const end = Date.now() + timeout;
  const seen = [];
  for (;;) {
    const s = await central.bulkStatus(jobId);
    seen.push(s);
    if (s.stage === 'complete' || s.stage === 'failed') return { final: s, seen };
    if (Date.now() > end) throw new Error(`engine did not settle: ${JSON.stringify(s)}`);
    await sleep(5);
  }
}
const rows = [{ id: '0', email: 'a@x.com' }, { id: '1', email: 'b@x.com' }];
const mp = () => new ApiError(503, 'provider_monitor_pending', 'MillionVerifier is not ready to report on this file yet (monitor_pending).');

test('engine: monitor_pending / 429 / 503 during monitoring keep watching the SAME provider job until it finishes', async () => {
  const errs = [mp(), mp(), Object.assign(new ApiError(429, 'rate_limited', 'slow'), { retryAfterMs: 30 }), new ApiError(503, 'provider_unavailable', 'HTTP 503'), mp()];
  const h = engineHarness({ statuses: (n) => errs[n - 1] || 'finished' });
  try {
    const job = await h.central.createBulkJob(rows, 'f.csv', 'live', { provider: 'millionverifier' });
    const { final, seen } = await settleEngine(h.central, job.jobId);
    assert.equal(final.stage, 'complete');
    assert.equal(h.calls.create, 1, 'never re-submitted');
    assert.ok(seen.some((s) => s.monitor?.failing && s.stage !== 'failed'), 'reported as a temporary monitoring problem, not a failure');
    assert.equal(final.monitor, null);
    const results = await h.central.bulkResults(job.jobId);
    assert.deepEqual(results.results.map((r) => r.result), ['valid', 'invalid']);
  } finally {
    h.central.shutdown();
  }
});

test('engine: permanent monitoring errors and provider verdicts end the job with a precise failure code', async () => {
  for (const [script, code] of [
    [() => new ApiError(401, 'auth_failure', 'bad key'), 'auth_failure'],
    [() => new ApiError(404, 'provider_job_not_found', 'gone'), 'provider_job_not_found'],
    [() => 'canceled', 'provider_job_failed'],
    [() => 'paused', 'provider_job_paused'],
  ]) {
    const h = engineHarness({ statuses: script });
    try {
      const job = await h.central.createBulkJob(rows, 'f.csv', 'live', { provider: 'millionverifier' });
      const { final } = await settleEngine(h.central, job.jobId);
      assert.equal(final.stage, 'failed');
      assert.equal(final.failureCode, code);
      assert.equal(h.calls.create, 1);
    } finally {
      h.central.shutdown();
    }
  }
});

test('engine: monitoring gives up only after the configured time without one successful check (monitor_timeout)', async () => {
  const h = engineHarness({ statuses: () => mp(), timing: { monitorMaxMs: 80 } });
  try {
    const job = await h.central.createBulkJob(rows, 'f.csv', 'live', { provider: 'millionverifier' });
    const { final } = await settleEngine(h.central, job.jobId);
    assert.equal(final.failureCode, 'monitor_timeout');
    assert.match(final.failureReason, /not submitted again/);
    assert.ok(h.calls.status >= 3);
  } finally {
    h.central.shutdown();
  }
});

test('engine: re-attaching after a restart works during a registry outage (results come from the provider)', async () => {
  const store = memoryStore();
  store.state.lookupFails = () => regErr('registry_unavailable');
  const h = engineHarness({ statuses: () => 'finished', store });
  try {
    const job = await h.central.resumeBulkJob({ provider: 'millionverifier', rawId: 'F1', rows: [...rows, { id: '2', email: 'c@x.com' }] });
    const { final } = await settleEngine(h.central, job.jobId);
    assert.equal(final.stage, 'complete');
    const out = await h.central.bulkResults(job.jobId);
    assert.deepEqual(out.results.map((r) => [r.email, r.result, Boolean(r.retryable)]), [['a@x.com', 'valid', false], ['b@x.com', 'invalid', false], ['c@x.com', 'unknown', true]]);
    assert.equal(h.calls.create, 0);
  } finally {
    h.central.shutdown();
  }
});

// =============================================================================== runner + real provider adapters

test('provider: monitor_pending for a while (registry off) — the batch waits, is never re-uploaded, and completes', async () => {
  const mv = installMillionVerifier({ fileinfo: (id, n) => (n <= 6 ? mvError('monitor_pending') : null) });
  const t = await startApp({ engine: null });
  try {
    const j = await t.newJob('a', { n: 150, batch: 100 });
    const seen = [];
    const f = await t.waitFor(j, (x) => {
      if (x.provider_issue) seen.push(x.provider_issue.category);
      return finished(x);
    });
    assert.equal(f.status, 'completed', JSON.stringify(f.batches.map((b) => b.error_message)));
    assert.equal(mv.calls.upload, 2, 'one upload per batch');
    assert.equal(f.counts.verified, 150);
    assert.equal(f.credits_used, 150);
    assert.ok(f.batches.every((b) => b.attempt_count === 1), 'monitoring errors did not use batch attempts');
  } finally {
    mv.restore();
    await t.close();
  }
});

test('provider: monitor_pending with the real engine + registry — job completes, nothing re-submitted, results synced', async () => {
  const store = memoryStore();
  const mv = installMillionVerifier({ fileinfo: (id, n) => (n <= 4 ? mvError('monitor_pending') : null) });
  const t = await startApp({ engine: null, store, env: { ...LIVE, EMAIL_REGISTRY_SAVE_RATE_PER_MINUTE: '6000' } });
  try {
    const j = await t.newJob('a', { n: 120, batch: 100 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'completed');
    assert.equal(mv.calls.upload, 2);
    await t.central.savesIdle();
    assert.equal(store.records.size, 120);
    const done = await t.job(j);
    assert.deepEqual([done.registry_sync.status, done.registry_sync.synced, done.registry_sync.pending], ['completed', 120, 0]);
  } finally {
    mv.restore();
    await t.close();
  }
});

test('provider: monitor_pending -> in progress -> finished: the batch follows the file through every state with one upload', async () => {
  // MillionVerifier answers monitor_pending (3x), then reports the file in progress (3x), then finished.
  const mv = installMillionVerifier({
    fileinfo: (id, n, emails) => (n <= 3 ? mvError('monitor_pending') : n <= 6 ? mvStatus(id, 'in_progress', emails) : null),
  });
  const t = await startApp({ engine: null });
  try {
    const j = await t.newJob('a', { n: 80, batch: 100 });
    const seen = new Set();
    const f = await t.waitFor(j, (x) => {
      if (x.provider_status) seen.add(x.provider_status);
      const b = x.batches?.[0];
      if (b?.monitor?.failing) seen.add(`monitor:${b.monitor.category}`);
      return finished(x);
    });
    assert.equal(f.status, 'completed', JSON.stringify(f.batches.map((b) => b.error_message)));
    assert.equal(mv.calls.upload, 1, 'never uploaded again');
    assert.ok(mv.calls.fileinfo >= 7, 'polled through monitor_pending and in_progress');
    assert.equal(f.counts.verified, 80);
    assert.equal(f.credits_used, 80, 'credits counted once');
    assert.equal(f.batches[0].attempt_count, 1, 'monitor_pending did not consume batch attempts');
    assert.equal(f.batches[0].error_message, null);
    assert.equal(f.provider_status, null, 'no provider warning once finished');
  } finally {
    mv.restore();
    await t.close();
  }
});

test('provider: monitor_pending past the monitoring window fails only that batch; resume re-attaches to the SAME file, keeps completed batches, no extra credits', async () => {
  let stuck = true;
  // Batch 1 (file 901) finishes normally; batch 2 (file 902) keeps answering monitor_pending.
  const mv = installMillionVerifier({ fileinfo: (id) => (stuck && id === '902' ? mvError('monitor_pending') : null) });
  const t = await startApp({ engine: null, centralTiming: { monitorMaxMs: 150 }, runner: { monitorMaxMs: 150 } });
  try {
    const j = await t.newJob('a', { n: 150, batch: 100 });
    const failed = await t.waitFor(j, finished);
    assert.equal(failed.status, 'failed');
    const [b1, b2] = failed.batches;
    assert.equal(b1.status, 'completed');
    assert.equal(b2.status, 'failed');
    assert.equal(b2.error_kind, 'provider_monitoring');
    assert.match(b2.error_message, /not submitted again/);
    assert.doesNotMatch(b2.error_message, /switch to NeverBounce/, 'never advises paying twice');
    assert.equal(b2.provider_job_ref, '902', 'provider file reference kept for re-attaching');
    assert.equal(mv.calls.upload, 2);
    assert.equal(failed.credits_used, 100, 'only the finished batch is charged');
    assert.equal(failed.actions.can_resume, true);

    const db = t.bulk.db;
    const b1Leads = db.all('SELECT id, verification_status, verified_at, verification_result_json FROM bulk_verification_job_leads WHERE batch_id = ? ORDER BY id', b1.id);
    const b1File = db.get('SELECT id, sha256 FROM verification_files WHERE id = ?', b1.output_file.id);

    stuck = false; // MillionVerifier can report on file 902 again
    const r = await t.api.post(`/bulk-verification/jobs/${j.id}/resume`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const done = await t.waitFor(j, (x) => x.status === 'completed');
    assert.equal(mv.calls.upload, 2, 'resume re-attached to file 902: no new upload, no second charge');
    assert.equal(done.credits_used, 150);
    assert.equal(done.counts.verified, 150);
    assert.deepEqual(db.all('SELECT id, verification_status, verified_at, verification_result_json FROM bulk_verification_job_leads WHERE batch_id = ? ORDER BY id', b1.id), b1Leads, 'completed records untouched');
    assert.deepEqual(db.get('SELECT id, sha256 FROM verification_files WHERE id = ?', b1.output_file.id), b1File, 'batch 1 file kept as it was');
    assert.equal(done.batches[1].provider_job_ref, null, 'reference cleared once its results are saved (never re-attached again)');
  } finally {
    mv.restore();
    await t.close();
  }
});

test('provider: messages about an already-submitted file never advise switching to NeverBounce (that would pay twice)', async () => {
  const mv = installMillionVerifier({ fileinfo: () => new Response('upstream down', { status: 503 }) });
  const t = await startApp({ engine: null, centralTiming: { monitorMaxMs: 300 }, runner: { monitorMaxMs: 300 } });
  try {
    const j = await t.newJob('a', { n: 20, batch: 100 });
    const issues = [];
    const f = await t.waitFor(j, (x) => {
      if (x.provider_issue) issues.push(x.provider_issue.lastError);
      return finished(x);
    });
    assert.equal(f.status, 'failed');
    assert.ok(issues.length > 0, 'the page showed the status-check problem while it was retried');
    for (const m of [...issues, f.batches[0].error_message, f.error_message]) {
      assert.doesNotMatch(String(m), /switch to NeverBounce/i, m);
    }
    assert.match(f.batches[0].error_message, /HTTP 503/);
    assert.equal(f.batches[0].provider_job_ref, '901', 'Retry re-attaches to the same file');
    assert.equal(mv.calls.upload, 1);
  } finally {
    mv.restore();
    await t.close();
  }
});

test('provider: monitor_pending while downloading the finished report is retried; nothing is uploaded again', async () => {
  const mv = installMillionVerifier({ download: (id, n) => (n <= 2 ? mvError('monitor_pending') : null) });
  const t = await startApp({ engine: null });
  try {
    const j = await t.newJob('a', { n: 60, batch: 100 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'completed', JSON.stringify(f.batches.map((b) => b.error_message)));
    assert.equal(mv.calls.upload, 1);
    assert.equal(mv.calls.download, 3);
    assert.equal(f.credits_used, 60);
  } finally {
    mv.restore();
    await t.close();
  }
});

test('provider: a file cancelled at MillionVerifier fails the batch at once; a user retry submits it once more', async () => {
  let cancelFirst = true;
  const mv = installMillionVerifier({
    fileinfo: (id, n, emails) => {
      if (cancelFirst && id === '901') return Response.json({ file_id: id, status: 'canceled', percent: 0, total_rows: emails.length, error: '' });
      return null;
    },
  });
  const t = await startApp({ engine: null });
  try {
    const j = await t.newJob('a', { n: 50, batch: 100 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'failed');
    assert.equal(mv.calls.upload, 1);
    assert.match(f.batches[0].error_message, /canceled/);
    assert.equal(f.batches[0].submission_state, 'provider_failed');
    assert.equal(f.batches[0].attempt_count, 1, 'no automatic re-attach loop to a dead file');

    cancelFirst = false;
    const r = await t.api.post(`/bulk-verification/jobs/${j.id}/batches/${f.batches[0].id}/retry`);
    assert.equal(r.status, 200);
    const done = await t.waitFor(j, (x) => x.status === 'completed');
    assert.equal(mv.calls.upload, 2, 'exactly one new submission, chosen by the user');
    assert.equal(done.counts.verified, 50);
  } finally {
    mv.restore();
    await t.close();
  }
});

test('provider: a file paused at MillionVerifier (credits) keeps its id; retry re-attaches without a new upload', async () => {
  let paused = true;
  const mv = installMillionVerifier({ fileinfo: (id, n, emails) => (paused ? mvStatus(id, 'paused', emails) : null) });
  const t = await startApp({ engine: null });
  try {
    const j = await t.newJob('a', { n: 40, batch: 100 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'failed');
    assert.match(f.batches[0].error_message, /paused/);
    assert.ok(f.batches[0].provider_job_ref, 'provider reference kept');
    paused = false; // the user resumed the file in the MillionVerifier dashboard
    await t.api.post(`/bulk-verification/jobs/${j.id}/resume`);
    assert.equal((await t.waitFor(j, finished)).status, 'completed');
    assert.equal(mv.calls.upload, 1, 'no second upload');
  } finally {
    mv.restore();
    await t.close();
  }
});

test('provider: invalid API key / insufficient credits fail the job without retries; other jobs are unaffected', async () => {
  const realFetch = globalThis.__realFetch || globalThis.fetch;
  globalThis.__realFetch = realFetch;
  let uploads = 0;
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === 'bulkapi.millionverifier.com' && u.pathname.endsWith('/upload')) {
      uploads += 1;
      return mvError('Insufficient credits');
    }
    return realFetch(url, init);
  };
  const t = await startApp({ engine: null });
  try {
    const j = await t.newJob('a', { n: 20, batch: 100 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'failed');
    assert.match(f.error_message, /enough credits/);
    assert.equal(uploads, 1, 'a permanent error is not retried automatically');
    assert.equal(f.batches[0].submission_state, null, 'nothing was submitted, so a retry may upload');
  } finally {
    globalThis.fetch = realFetch;
    await t.close();
  }
});

test('provider: transient upload failures (HTTP 503 / 429) are retried with back-off and then succeed', async () => {
  const realFetch = globalThis.__realFetch || globalThis.fetch;
  const mv = installMillionVerifier();
  const inner = globalThis.fetch;
  let n = 0;
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === 'bulkapi.millionverifier.com' && u.pathname.endsWith('/upload') && ++n <= 2) {
      return n === 1 ? new Response('busy', { status: 503 }) : new Response('slow', { status: 429, headers: { 'retry-after': '0' } });
    }
    return inner(url, init);
  };
  const t = await startApp({ engine: null });
  try {
    const j = await t.newJob('a', { n: 30, batch: 100 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'completed');
    assert.equal(mv.calls.upload, 1, 'only the accepted upload created a file');
  } finally {
    globalThis.fetch = realFetch;
    mv.restore();
    await t.close();
  }
});

test('provider restart recovery: the in-flight MillionVerifier file is re-attached by a new process, not re-uploaded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bulk-rel-restart-'));
  const dbFile = join(dir, 'bulk.sqlite');
  const storageDir = join(dir, 'files');
  let running = true;
  const mv = installMillionVerifier({ fileinfo: (id, n, emails) => (running ? mvStatus(id, 'in_progress', emails) : null) });
  try {
    const a = await startApp({ engine: null, dbFile, storageDir });
    const j = await a.newJob('a', { n: 60, batch: 100 });
    await a.waitFor(j, (x) => x.batches[0].provider_job_ref);
    await a.close(); // service restart while MillionVerifier is still verifying

    running = false;
    const b = await startApp({ engine: null, dbFile, storageDir });
    try {
      assert.equal(b.bulk.runner.recover(), 1);
      const f = await b.waitFor(j, finished);
      assert.equal(f.status, 'completed');
      assert.equal(mv.calls.upload, 1, 're-attached, not re-submitted');
      assert.equal(f.credits_used, 60);
    } finally {
      await b.close();
    }
  } finally {
    mv.restore();
  }
});

// =============================================================================== registry synchronisation

function queueHarness(store, opts = {}) {
  const db = openBulkDatabase(':memory:', { logger: quiet });
  const journal = createRegistryJournal(db);
  const q = createSaveQueue({ store, ratePerMinute: 60_000, concurrency: 2, baseDelayMs: 5, maxDelayMs: 40, logger: quiet, journal, ...opts });
  return { db, journal, q };
}
const payload = (email, result = 'valid') => ({ email, status: 'completed', result, provider: 'millionverifier', reason: 'x', metadata: { origin: 'csv_import' } });

test('registry: HTTP 429 pauses the whole queue (Retry-After honoured), then every record is saved once', async () => {
  const store = memoryStore();
  let limited = 2;
  const sendTimes = [];
  store.state.saveFails = () => {
    sendTimes.push(Date.now());
    return limited-- > 0 ? regErr('registry_rate_limited', { retryAfterMs: 150 }) : null;
  };
  const h = queueHarness(store);
  const t0 = Date.now();
  h.q.enqueueMany(['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com'].map((e) => ({ payload: payload(e), meta: { jobId: 'J1' } })));
  await h.q.idle();
  assert.equal(store.records.size, 4);
  assert.ok(sendTimes.slice(2).every((ts) => ts - t0 >= 140), 'nothing was sent while the registry asked to wait');
  assert.deepEqual(h.journal.jobStats('J1'), { pending: 0, synced: 4, failed: 0, total: 4, lastSyncedAt: h.journal.jobStats('J1').lastSyncedAt, lastError: null });
  assert.ok(h.q.stats().rateLimited >= 1);
});

test('registry: HTTP 500 / outage — retried with back-off until the registry is back; nothing lost', async () => {
  const store = memoryStore();
  let down = 4;
  store.state.saveFails = () => (down-- > 0 ? regErr('registry_unavailable', { httpStatus: 500 }) : null);
  const h = queueHarness(store);
  h.q.enqueueMany(['a@x.com', 'b@x.com'].map((e) => ({ payload: payload(e), meta: { jobId: 'J1' } })));
  await h.q.idle();
  assert.equal(store.records.size, 2);
  assert.equal(h.journal.jobStats('J1').synced, 2);
});

test('registry: partial success — rejected records are parked as failed, the rest are synced; manual retry re-sends only the failed ones', async () => {
  const store = memoryStore();
  const reject = new Set(['bad1@x.com', 'bad2@x.com']);
  store.state.saveFails = (p) => (reject.has(p.email) ? regErr('registry_validation') : null);
  const h = queueHarness(store);
  h.q.enqueueMany(['ok1@x.com', 'bad1@x.com', 'ok2@x.com', 'bad2@x.com'].map((e) => ({ payload: payload(e), meta: { jobId: 'J1' } })));
  await h.q.idle();
  let s = h.journal.jobStats('J1');
  assert.deepEqual([s.synced, s.failed, s.pending], [2, 2, 0]);
  assert.equal(s.lastError.code, 'registry_validation');
  assert.equal(store.state.saves, 4, 'a validation error is not retried automatically');

  reject.clear();
  const savesBefore = store.state.saves;
  assert.equal(h.q.retryFailed({ jobId: 'J1' }), 2);
  await h.q.idle();
  assert.equal(store.state.saves - savesBefore, 2, 'only the failed records were sent again');
  s = h.journal.jobStats('J1');
  assert.deepEqual([s.synced, s.failed, s.pending], [4, 0, 0]);
});

test('registry: duplicate results for the same email and job are merged into one pending record (one request)', async () => {
  const store = memoryStore();
  let release;
  const gate = new Promise((r) => (release = r));
  const h = queueHarness(store, { concurrency: 1 });
  const origSave = store.save;
  store.save = async (p) => {
    if (p.email === 'block@x.com') await gate;
    return origSave(p);
  };
  h.q.enqueue(payload('block@x.com'), null, { jobId: 'J1' }); // occupies the only slot
  h.q.enqueueMany([{ payload: payload('dup@x.com', 'valid'), meta: { jobId: 'J1' } }]);
  h.q.enqueueMany([{ payload: payload('dup@x.com', 'invalid'), meta: { jobId: 'J1' } }]);
  assert.equal(h.db.get("SELECT COUNT(*) n FROM registry_sync_queue WHERE normalized_email = 'dup@x.com'").n, 1);
  release();
  await h.q.idle();
  assert.equal(store.state.saves, 2);
  assert.equal(store.records.get('dup@x.com').result, 'invalid', 'the newest result is the one saved');
});

test('registry: after the attempt budget a record becomes failed (dead letter), never silently dropped', async () => {
  const store = memoryStore();
  store.state.saveFails = () => regErr('registry_unavailable');
  const h = queueHarness(store, { maxAttempts: 3 });
  h.q.enqueue(payload('x@x.com'), null, { jobId: 'J9' });
  await h.q.idle();
  const row = h.db.get('SELECT status, attempts, last_error_code FROM registry_sync_queue');
  assert.deepEqual([row.status, row.attempts, row.last_error_code], ['failed', 3, 'registry_unavailable']);
});

test('registry: unsent records survive a restart and are re-sent by the next process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reg-restart-'));
  const file = join(dir, 'db.sqlite');
  const store = memoryStore();
  store.state.saveFails = () => regErr('registry_unavailable');
  const db1 = openBulkDatabase(file, { logger: quiet });
  const q1 = createSaveQueue({ store, ratePerMinute: 6000, baseDelayMs: 10_000, logger: quiet, journal: createRegistryJournal(db1) });
  q1.enqueueMany(['r1@x.com', 'r2@x.com'].map((e) => ({ payload: payload(e), meta: { jobId: 'J1' } })));
  await sleep(50);
  q1.stop(); // crash / restart while the registry was down
  db1.close();

  store.state.saveFails = null;
  const db2 = openBulkDatabase(file, { logger: quiet });
  const j2 = createRegistryJournal(db2);
  const q2 = createSaveQueue({ store, ratePerMinute: 6000, baseDelayMs: 5, logger: quiet });
  assert.equal(q2.pendingPayload('r1@x.com') ?? null, null, 'unknown before the journal is attached');
  assert.equal(q2.attachJournal(j2), 2, 'both pending records reloaded');
  assert.equal(q2.pendingPayload('r1@x.com')?.email, 'r1@x.com', 'reusable instead of paying again');
  await sleep(10);
  await q2.idle();
  assert.equal(store.records.size, 2);
  assert.equal(j2.jobStats('J1').synced, 2);
  q2.stop();
  db2.close();
});

test('registry outage during a bulk job: verification completes with every result kept; sync is reported and retried separately', async () => {
  const store = memoryStore();
  store.state.saveFails = () => regErr('registry_unavailable');
  const mv = installMillionVerifier();
  const t = await startApp({ engine: null, store, env: { ...LIVE, EMAIL_REGISTRY_SAVE_RATE_PER_MINUTE: '6000', EMAIL_REGISTRY_SYNC_MAX_ATTEMPTS: '1' } });
  try {
    const j = await t.newJob('a', { n: 80, batch: 100 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'completed', 'a registry outage does not fail verification');
    assert.equal(f.counts.verified, 80);
    await t.central.savesIdle();
    const before = await t.job(j);
    assert.equal(before.registry_sync.status, 'partially_failed');
    assert.equal(before.registry_sync.failed, 80);
    assert.equal(before.actions.can_retry_registry_sync, true);

    store.state.saveFails = null; // the registry is back
    const r = await t.api.post(`/bulk-verification/jobs/${j.id}/registry-sync/retry`);
    assert.equal(r.body.requeued, 80);
    await t.central.savesIdle();
    const after = await t.job(j);
    assert.deepEqual([after.registry_sync.status, after.registry_sync.synced], ['completed', 80]);
    assert.equal(after.counts.verified, 80, 'results untouched');
    assert.equal(mv.calls.upload, 1, 'verification was not repeated');
    assert.equal(store.records.size, 80);
  } finally {
    mv.restore();
    await t.close();
  }
});

test('registry lookup unavailable before submission: the batch waits (own budget) and submits once the registry answers', async () => {
  const store = memoryStore();
  let lookupDown = 3;
  store.state.lookupFails = () => (lookupDown-- > 0 ? regErr('registry_rate_limited', { retryAfterMs: 0 }) : null);
  const mv = installMillionVerifier();
  const t = await startApp({ engine: null, store, env: { ...LIVE, EMAIL_REGISTRY_SAVE_RATE_PER_MINUTE: '6000' } });
  try {
    const j = await t.newJob('a', { n: 30, batch: 100 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'completed', JSON.stringify(f.batches[0].error_message));
    assert.equal(mv.calls.upload, 1);
  } finally {
    mv.restore();
    await t.close();
  }
});

// =============================================================================== lifecycle

test('lifecycle: a job is never reported completed while another batch failed (retrying one batch on its own)', async () => {
  const engine = createFakeEngine();
  engine.state.failEmails = new Set(['a3@example.com']); // batch 1 completes with one failed record
  engine.state.createErrorFor = (r, filename) => (filename.includes('_batch_002_') ? Object.assign(new Error('Not enough credits.'), { status: 402, code: 'insufficient_credits' }) : null);
  const t = await startApp({ engine });
  try {
    const j = await t.newJob('a', { n: 150, batch: 100 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'failed');
    engine.state.failEmails.clear();
    // Retry only batch 1's failed record: before the fix the job ended "completed" with batch 2 unverified.
    await t.api.post(`/bulk-verification/jobs/${j.id}/batches/${f.batches[0].id}/retry`);
    const g = await t.waitFor(j, (x) => finished(x) && x.batches[0].status === 'completed' && x.batches[0].failed_count === 0);
    assert.equal(g.status, 'failed');
    assert.match(g.error_message, /Batch 2 did not complete/);
    assert.equal(g.batches[1].status, 'failed');
  } finally {
    await t.close();
  }
});

test('lifecycle: pause during a retry back-off takes effect promptly; resume finishes without losing results', async () => {
  const engine = createFakeEngine();
  for (let i = 0; i < 2; i++) engine.state.createErrors.push(Object.assign(new Error('temporarily unavailable'), { status: 503, code: 'provider_unavailable' }));
  const t = await startApp({ engine, runner: { verifyBackoffMs: [5_000, 5_000, 5_000] } });
  try {
    const j = await t.newJob('a', { n: 50, batch: 100 });
    await t.waitFor(j, (x) => x.batches[0].error_message);
    const started = Date.now();
    await t.api.post(`/bulk-verification/jobs/${j.id}/pause`);
    const p = await t.waitFor(j, (x) => x.status === 'paused', 3_000);
    assert.ok(Date.now() - started < 3_000);
    assert.equal(p.batches[0].status, 'pending');
    await t.api.post(`/bulk-verification/jobs/${j.id}/resume`);
    const f = await t.waitFor(j, finished, 15_000);
    assert.equal(f.status, 'completed');
    assert.equal(f.counts.verified, 50);
  } finally {
    await t.close();
  }
});

test('lifecycle: cancelling during a back-off (no provider job yet) cancels promptly; cancelled stays cancelled', async () => {
  const engine = createFakeEngine();
  for (let i = 0; i < 3; i++) engine.state.createErrors.push(Object.assign(new Error('temporarily unavailable'), { status: 503, code: 'provider_unavailable' }));
  const t = await startApp({ engine, runner: { verifyBackoffMs: [5_000, 5_000, 5_000] } });
  try {
    const j = await t.newJob('a', { n: 50, batch: 100 });
    await t.waitFor(j, (x) => x.batches[0].error_message);
    await t.api.post(`/bulk-verification/jobs/${j.id}/cancel`);
    const c = await t.waitFor(j, (x) => x.status === 'cancelled', 3_000);
    assert.deepEqual(c.batches.map((b) => b.status), ['cancelled']);
    t.bulk.runner.enqueue(j.id);
    t.bulk.runner.sweep();
    await t.bulk.runner.idle();
    assert.equal((await t.job(j)).status, 'cancelled');
    assert.equal((await t.api.post(`/bulk-verification/jobs/${j.id}/resume`)).status, 409);
  } finally {
    await t.close();
  }
});

// =============================================================================== database

test('database: a write blocked by another connection waits (busy_timeout), then reports SQLITE_BUSY as transient', () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-busy-'));
  const file = join(dir, 'db.sqlite');
  const a = openBulkDatabase(file, { busyTimeoutMs: 50, logger: quiet });
  const b = openBulkDatabase(file, { busyTimeoutMs: 50, logger: quiet });
  try {
    assert.equal(a.integrity, 'ok');
    a.raw.exec('BEGIN IMMEDIATE');
    a.run("INSERT INTO registry_sync_queue (normalized_email, payload_json, status, created_at, updated_at) VALUES ('a@x', '{}', 'pending', 'now', 'now')");
    const t0 = Date.now();
    let err;
    try {
      b.tx(() => b.run("INSERT INTO registry_sync_queue (normalized_email, payload_json, status, created_at, updated_at) VALUES ('b@x', '{}', 'pending', 'now', 'now')"));
    } catch (e) {
      err = e;
    }
    assert.ok(Date.now() - t0 >= 40, 'waited for the lock');
    assert.deepEqual(classifySqliteError(err), { name: 'SQLITE_BUSY', kind: 'database', transient: true });
    assert.equal(classifyError(err).transient, true);
    a.raw.exec('COMMIT');
    b.tx(() => b.run("INSERT INTO registry_sync_queue (normalized_email, payload_json, status, created_at, updated_at) VALUES ('b@x', '{}', 'pending', 'now', 'now')"));
    assert.equal(a.get('SELECT COUNT(*) n FROM registry_sync_queue').n, 2, 'both writes landed after the lock was released');
  } finally {
    a.close();
    b.close();
  }
});

test('database: a failed transaction leaves nothing behind; SQLite errors are classified', () => {
  const db = openBulkDatabase(':memory:', { logger: quiet });
  const ins = (e) => db.run("INSERT INTO registry_sync_queue (normalized_email, payload_json, status, created_at, updated_at) VALUES (?, '{}', 'pending', 'now', 'now')", e);
  assert.throws(() => db.tx(() => {
    ins('one@x');
    ins('two@x');
    throw new Error('boom');
  }), /boom/);
  assert.equal(db.get('SELECT COUNT(*) n FROM registry_sync_queue').n, 0);
  ins('dup@x');
  let constraint;
  try {
    ins('dup@x'); // two pending rows for the same email and job violate ux_registry_sync_pending
  } catch (e) {
    constraint = e;
  }
  assert.equal(classifySqliteError(constraint).name, 'SQLITE_CONSTRAINT');
  assert.equal(classifySqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 517 }).name, 'SQLITE_BUSY_SNAPSHOT');
  for (const [code, name, kind] of [[13, 'SQLITE_FULL', 'storage'], [10, 'SQLITE_IOERR', 'storage'], [8, 'SQLITE_READONLY', 'storage'], [6, 'SQLITE_LOCKED', 'database']]) {
    const c = classifySqliteError({ code: 'ERR_SQLITE_ERROR', errcode: code });
    assert.deepEqual([c.name, c.kind, c.transient], [name, kind, true]);
  }
  assert.equal(classifySqliteError({ code: 'ERR_SQLITE_ERROR', errcode: 11 }).fatal, true);
  db.close();
});

test('database: migration 3 is additive — an existing database keeps its jobs and gains the sync table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-mig-'));
  const file = join(dir, 'db.sqlite');
  let db = openBulkDatabase(file, { logger: quiet });
  db.run("INSERT INTO verification_folders (id, owner_id, folder_name, created_at, updated_at) VALUES ('f1', 'o', 'F', 'now', 'now')");
  // Simulate a production database from before this change (migrations 1-2 only).
  db.raw.exec('DROP TABLE registry_sync_queue; DELETE FROM schema_migrations WHERE id = 3;');
  db.close();
  db = openBulkDatabase(file, { logger: quiet });
  assert.deepEqual(db.migrations().map((m) => m.id), [1, 2, 3, 4, 5, 6]); // 4: display_name, 5: folder deleted_at, 6: api_tokens (all additive)
  assert.equal(db.get("SELECT folder_name FROM verification_folders WHERE id = 'f1'").folder_name, 'F');
  assert.equal(db.get('SELECT COUNT(*) n FROM registry_sync_queue').n, 0);
  db.close();
});

test('database: migration 5 is additive — existing folders are kept and stay visible; names stay unique among live folders', () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-mig5-'));
  const file = join(dir, 'db.sqlite');
  let db = openBulkDatabase(file, { logger: quiet });
  // Simulate a database from before migration 5 (the deployed state: migrations 1-4).
  db.raw.exec(`
    DROP INDEX ux_folders_owner_parent_name;
    ALTER TABLE verification_folders DROP COLUMN deleted_at;
    CREATE UNIQUE INDEX ux_folders_owner_parent_name ON verification_folders (owner_id, IFNULL(parent_folder_id, ''), lower(folder_name));
    DELETE FROM schema_migrations WHERE id = 5;
  `);
  db.run("INSERT INTO verification_folders (id, owner_id, folder_name, created_at, updated_at) VALUES ('p', 'o', '12.14.26', 'now', 'now')");
  db.run("INSERT INTO verification_folders (id, owner_id, parent_folder_id, folder_name, created_at, updated_at) VALUES ('c', 'o', 'p', 'DIMX', 'now', 'now')");
  db.close();
  db = openBulkDatabase(file, { logger: quiet });
  assert.deepEqual(db.migrations().map((m) => m.id), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(db.all('SELECT id, folder_name, deleted_at FROM verification_folders ORDER BY id').map((r) => [r.id, r.folder_name, r.deleted_at]), [['c', 'DIMX', null], ['p', '12.14.26', null]]);
  assert.throws(() => db.run("INSERT INTO verification_folders (id, owner_id, folder_name, created_at, updated_at) VALUES ('p2', 'o', '12.14.26', 'now', 'now')"), /UNIQUE/);
  db.run("UPDATE verification_folders SET deleted_at = 'now' WHERE id IN ('p', 'c')");
  db.run("INSERT INTO verification_folders (id, owner_id, folder_name, created_at, updated_at) VALUES ('p2', 'o', '12.14.26', 'now', 'now')"); // a deleted name is free again
  db.close();
});

// =============================================================================== files

test('files: 5,000 and 10,000 leads are accepted (limit 10,000 per import); 10,001 and invalid CSV are rejected', () => {
  for (const n of [1000, 5000, 10000]) assert.equal(parseLeadsCsv(leadsCsv(n), 'ok.csv').rows.length, n);
  assert.throws(() => parseLeadsCsv(leadsCsv(10001), 'big.csv'), (e) => e.code === 'too_many_leads' && e.status === 413 && e.details.total_rows === 10001);
  assert.throws(() => parseLeadsCsv('email,name\n"a@x.com,unterminated\nb@x.com,ok', 'bad.csv'), (e) => e.code === 'corrupted_file');
});

test('files: 1,000 leads with duplicates — every exported row matches its stored result; files land in the job folder', async () => {
  const engine = createFakeEngine();
  const t = await startApp({ engine });
  try {
    // 800 unique + 200 repeats (different case), mixed results.
    const emails = Array.from({ length: 800 }, (_, i) => (i % 5 === 0 ? `invalid${i}@example.com` : i % 7 === 0 ? `catchall${i}@example.com` : `u${i}@example.com`));
    const rowsCsv = ['name,email', ...emails.map((e, i) => `n${i},${e}`), ...emails.slice(0, 200).map((e, i) => `dup${i},${e.toUpperCase()}`)].join('\n');
    const j = await t.newJob('a', { csv: rowsCsv, batch: 250 });
    assert.equal(j.total_eligible, 800);
    assert.equal(j.total_duplicates, 200);
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'completed');
    assert.equal(engine.state.calls.filter((c) => c.type === 'create').reduce((n, c) => n + c.emails.length, 0), 800, 'each unique email verified once');

    const all = Papa.parse((await t.api.raw(`/bulk-verification/jobs/${j.id}/download`)).text.replace(/^﻿/, ''), { header: true, skipEmptyLines: true }).data;
    assert.equal(all.length, 1000);
    const stored = new Map(t.bulk.db.all("SELECT normalized_email e, verification_status s FROM bulk_verification_job_leads WHERE job_id = ? AND eligibility = 'eligible'", j.id).map((r) => [r.e, r.s]));
    for (const row of all) assert.equal(row.verification_status, stored.get(row.email.toLowerCase()), row.email);
    assert.ok(all.slice(800).every((r) => /^Duplicate of row \d+\./.test(r.verification_reason)));

    const folder = await t.api.get(`/verification-folders/${f.job_folder.id}`);
    assert.equal(folder.body.files.length, 4 + 3, '4 batch files + all_results + verified_only + summary');
    assert.equal(f.job_folder.path.startsWith(f.destination_folder.path), true);
  } finally {
    await t.close();
  }
});
