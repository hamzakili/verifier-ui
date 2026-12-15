/**
 * Concurrent, independent Bulk Verification Jobs (multiple users, multiple jobs at once).
 *
 * A–H and J drive the real HTTP API + runner + SQLite with the controllable fake engine
 * (test/helpers/fakeEngine.js). I drives the REAL provider adapters (MillionVerifier and
 * NeverBounce, stubbed at fetch level). Every test uses its own temporary/in-memory database.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Papa from 'papaparse';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createRateLimiter } from '../src/providers/rateLimiter.js';
import { createFakeEngine } from './helpers/fakeEngine.js';
import { leadsCsv } from './helpers/leads.js';

const quiet = { info() {}, warn() {}, error() {} };
const LIVE = { MILLIONVERIFIER_API_KEY: 'TESTKEY_mv_abcd', NEVERBOUNCE_API_KEY: 'private_TESTnb' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startApp({ engine = createFakeEngine(), env = LIVE, dbFile = ':memory:', storageDir, runner = {} } = {}) {
  const dir = storageDir ?? mkdtempSync(join(tmpdir(), 'bulk-conc-'));
  const created = createApp(loadConfig({ MOCK_STARTING_CREDITS: '100000', ...env }), {
    bulk: {
      engine: engine ?? undefined,
      dbFile,
      storageDir: dir,
      resolveOwner: (req) => req.get('x-owner') ?? 'alice',
      logger: quiet,
      runner: { pollMs: 5, verifyBackoffMs: [20, 20, 20], exportBackoffMs: [5, 5, 5], ...runner },
    },
  });
  const server = await new Promise((r) => {
    const s = created.app.listen(0, () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function call(method, path, body, { owner = 'alice', mode = 'live' } = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'x-verifier-mode': mode, 'x-owner': owner, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  }
  const api = { get: (p, o) => call('GET', p, null, o), post: (p, b, o) => call('POST', p, b ?? {}, o) };

  /** Import + create a job for `owner` with emails `${prefix}{i}@example.com`. */
  async function newJob(owner, { n = 150, batch = 100, prefix = owner, extra = {}, mode = 'live' } = {}) {
    const f = await api.post('/verification-folders', { folder_name: `Dest ${owner} ${Math.random().toString(36).slice(2, 7)}` }, { owner });
    assert.equal(f.status, 201, JSON.stringify(f.body));
    const imp = await api.post('/bulk-verification/import', { filename: `${owner}.csv`, content: leadsCsv(n, { row: (i) => `N ${i},${prefix}${i}@example.com,Co` }) }, { owner });
    assert.equal(imp.status, 201, JSON.stringify(imp.body));
    const r = await api.post(
      '/bulk-verification/jobs',
      { import_id: imp.body.import.import_id, batch_size: batch, destination_folder_id: f.body.folder.id, job_name: `${owner}-job`, ...extra },
      { owner, mode },
    );
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { ...r.body.job, owner, importId: imp.body.import.import_id, folderId: f.body.folder.id };
  }
  async function job(j) {
    return (await api.get(`/bulk-verification/jobs/${j.id}/progress`, { owner: j.owner })).body.job;
  }
  async function waitFor(j, pred, timeout = 15_000) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      last = await job(j);
      if (pred(last)) return last;
      await sleep(10);
    }
    throw new Error(`timed out waiting for ${j.owner}; last: ${JSON.stringify({ status: last?.status, batches: last?.batches?.map((b) => b.status) })}`);
  }
  return {
    api, engine, bulk: created.bulk, central: created.central, storageDir: dir, newJob, job, waitFor,
    async close() {
      server.close();
      await created.bulk.close();
      created.central.shutdown?.();
    },
  };
}

const finished = (j) => ['completed', 'completed_with_errors', 'failed', 'cancelled', 'paused'].includes(j.status);
const owners = ['alice', 'bob', 'carol'];
const holdOwners = (engine, set) => {
  engine.state.holdIf = (j) => [...set].some((o) => j.filename?.startsWith(`${o}-job`));
};

// ---------------------------------------------------------------------------- A

test('A: three users start jobs at the same time; all three execute concurrently, no conflicts', async () => {
  const engine = createFakeEngine();
  const held = new Set(owners);
  holdOwners(engine, held);
  const t = await startApp({ engine });
  try {
    const jobs = await Promise.all(owners.map((o) => t.newJob(o)));
    // All three have a batch in flight at the same moment.
    await Promise.all(jobs.map((j) => t.waitFor(j, (x) => x.status === 'processing' && x.batches[0].status === 'processing')));
    assert.equal(engine.state.active.size, 3, 'three provider jobs running at once');
    assert.deepEqual(t.bulk.runner.runningJobs().sort(), jobs.map((j) => j.id).sort());

    held.clear();
    const finals = await Promise.all(jobs.map((j) => t.waitFor(j, finished)));
    for (const f of finals) {
      assert.equal(f.status, 'completed');
      assert.equal(f.counts.verified, 150);
      assert.equal(f.counts.failed, 0);
    }
    assert.ok(engine.state.maxActive >= 3);
  } finally {
    await t.close();
  }
});

test('A: a busy runner never blocks a new job — the 2nd/3rd job start while the 1st is still running', async () => {
  const engine = createFakeEngine();
  const held = new Set(['alice']);
  holdOwners(engine, held);
  const t = await startApp({ engine });
  try {
    const a = await t.newJob('alice');
    await t.waitFor(a, (x) => x.batches[0].status === 'processing');
    const [b, c] = await Promise.all([t.newJob('bob'), t.newJob('carol')]);
    // Bob and Carol finish completely while Alice's provider job is still running.
    for (const j of [b, c]) assert.equal((await t.waitFor(j, finished)).status, 'completed');
    assert.equal((await t.job(a)).status, 'processing');
    held.clear();
    assert.equal((await t.waitFor(a, finished)).status, 'completed');
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------- B

test('B: the same emails in two users\' jobs — both proceed independently, neither waits, each gets its own results', async () => {
  const engine = createFakeEngine();
  const held = new Set(['alice']);
  holdOwners(engine, held);
  const t = await startApp({ engine });
  try {
    // Identical lists (prefix "shared") for both users.
    const [a, b] = await Promise.all([t.newJob('alice', { prefix: 'shared' }), t.newJob('bob', { prefix: 'shared' })]);
    await t.waitFor(a, (x) => x.batches[0].status === 'processing');
    // Bob completes while Alice is still verifying the very same addresses.
    const bobDone = await t.waitFor(b, finished);
    assert.equal(bobDone.status, 'completed');
    assert.equal(bobDone.counts.verified, 150);
    assert.equal((await t.job(a)).status, 'processing');

    held.clear();
    const aliceDone = await t.waitFor(a, finished);
    assert.equal(aliceDone.status, 'completed');
    // Each job submitted its own provider jobs (2 batches each), with its own references.
    const creates = engine.state.calls.filter((c) => c.type === 'create');
    assert.equal(creates.length, 4);
    assert.equal(creates.filter((c) => c.filename.startsWith('alice-job')).length, 2);
    assert.equal(creates.filter((c) => c.filename.startsWith('bob-job')).length, 2);
    // Results are stored per job.
    for (const j of [a, b]) {
      const n = t.bulk.db.get("SELECT COUNT(*) n FROM bulk_verification_job_leads WHERE job_id = ? AND processing_status = 'completed' AND email = 'shared1@example.com'", j.id).n;
      assert.equal(n, 1);
    }
    // Credit rule: each job pays for what it sent to the provider.
    assert.equal(aliceDone.credits_used, 150);
    assert.equal(bobDone.credits_used, 150);
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------- C

test('C: one job fails (permanent provider error) — the other jobs continue and complete', async () => {
  const engine = createFakeEngine();
  engine.state.createErrorFor = (rows, filename) =>
    filename.startsWith('alice-job') ? Object.assign(new Error('Not enough credits for this job.'), { status: 402, code: 'insufficient_credits' }) : null;
  const t = await startApp({ engine });
  try {
    const [a, b, c] = await Promise.all(owners.map((o) => t.newJob(o)));
    const failed = await t.waitFor(a, finished);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error_message, /Not enough credits/);
    for (const j of [b, c]) {
      const f = await t.waitFor(j, finished);
      assert.equal(f.status, 'completed');
      assert.equal(f.error_message, null);
    }
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------- D

test('D: pausing job A pauses only A; B and C continue', async () => {
  const engine = createFakeEngine();
  const held = new Set(owners);
  holdOwners(engine, held);
  const t = await startApp({ engine });
  try {
    const [a, b, c] = await Promise.all(owners.map((o) => t.newJob(o)));
    await Promise.all([a, b, c].map((j) => t.waitFor(j, (x) => x.batches[0].status === 'processing')));
    const p = await t.api.post(`/bulk-verification/jobs/${a.id}/pause`, {}, { owner: 'alice' });
    assert.equal(p.body.job.status, 'pausing');
    for (const j of [b, c]) assert.equal((await t.job(j)).status, 'processing');
    held.clear();
    const pa = await t.waitFor(a, finished);
    assert.equal(pa.status, 'paused');
    assert.deepEqual(pa.batches.map((x) => x.status), ['completed', 'pending']); // running batch finished + saved
    for (const j of [b, c]) assert.equal((await t.waitFor(j, finished)).status, 'completed');
    // Resume continues A only from where it stopped.
    await t.api.post(`/bulk-verification/jobs/${a.id}/resume`, {}, { owner: 'alice' });
    assert.equal((await t.waitFor(a, (x) => x.status === 'completed')).counts.verified, 150);
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------- E

test('E: cancelling job B cancels only B; A and C continue', async () => {
  const engine = createFakeEngine();
  const held = new Set(owners);
  holdOwners(engine, held);
  const t = await startApp({ engine });
  try {
    const [a, b, c] = await Promise.all(owners.map((o) => t.newJob(o)));
    await Promise.all([a, b, c].map((j) => t.waitFor(j, (x) => x.batches[0].status === 'processing')));
    const r = await t.api.post(`/bulk-verification/jobs/${b.id}/cancel`, {}, { owner: 'bob' });
    assert.equal(r.body.job.status, 'cancelling');
    held.clear();
    const cb = await t.waitFor(b, finished);
    assert.equal(cb.status, 'cancelled');
    assert.deepEqual(cb.batches.map((x) => x.status), ['completed', 'cancelled']);
    for (const j of [a, c]) assert.equal((await t.waitFor(j, finished)).status, 'completed');
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------- F

test('F: browser refresh while three jobs run — same job ids, no duplicate provider jobs, progress continues', async () => {
  const engine = createFakeEngine();
  const held = new Set(owners);
  holdOwners(engine, held);
  const t = await startApp({ engine });
  try {
    const jobs = await Promise.all(owners.map((o) => t.newJob(o, { extra: { client_request_id: `req-${o}` } })));
    await Promise.all(jobs.map((j) => t.waitFor(j, (x) => x.batches[0].status === 'processing')));
    const createsBefore = engine.state.calls.filter((c) => c.type === 'create').length;
    assert.equal(createsBefore, 3);

    // What a reloaded page can send: list + detail + progress polls, a repeated create with the same
    // import / client_request_id, and a repeated "start".
    for (let round = 0; round < 3; round++) {
      for (const j of jobs) {
        const o = { owner: j.owner };
        assert.equal((await t.api.get('/bulk-verification/jobs', o)).status, 200);
        assert.equal((await t.api.get(`/bulk-verification/jobs/${j.id}`, o)).body.job.id, j.id);
        const again = await t.api.post(
          '/bulk-verification/jobs',
          { import_id: j.importId, batch_size: 100, destination_folder_id: j.folderId, client_request_id: `req-${j.owner}` },
          o,
        );
        assert.equal(again.status, 200);
        assert.equal(again.body.job.id, j.id);
        await t.api.post(`/bulk-verification/jobs/${j.id}/start`, {}, o);
      }
    }
    assert.equal(engine.state.calls.filter((c) => c.type === 'create').length, createsBefore, 'no new provider job');
    for (const o of owners) assert.equal(t.bulk.db.get('SELECT COUNT(*) n FROM bulk_verification_jobs WHERE owner_id = ?', o).n, 1);

    held.clear();
    for (const j of jobs) {
      const f = await t.waitFor(j, finished);
      assert.equal(f.status, 'completed');
      assert.equal(f.id, j.id);
    }
    assert.equal(engine.state.calls.filter((c) => c.type === 'create').length, 6, 'exactly one provider job per batch');
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------- G

test('G: restart while three jobs run — jobs recover, provider jobs re-attached, completed batches not repeated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bulk-conc-restart-'));
  const dbFile = join(dir, 'bulk.sqlite');
  const storageDir = join(dir, 'files');

  const engineA = createFakeEngine();
  engineA.state.holdIf = (j) => j.filename?.includes('_batch_002_'); // batch 2 of every job stays in flight
  const a = await startApp({ engine: engineA, dbFile, storageDir });
  const jobs = await Promise.all(owners.map((o) => a.newJob(o)));
  await Promise.all(jobs.map((j) => a.waitFor(j, (x) => x.batches[0].status === 'completed' && x.batches[1].status === 'processing')));
  const refs = jobs.map((j) => a.bulk.db.get('SELECT provider_job_ref r, submission_state s FROM bulk_verification_batches WHERE job_id = ? AND batch_number = 2', j.id));
  for (const r of refs) {
    assert.ok(r.r, 'provider reference persisted');
    assert.equal(r.s, 'submitted');
  }
  await a.close(); // stop mid-batch

  const engineB = createFakeEngine();
  const b = await startApp({ engine: engineB, dbFile, storageDir });
  try {
    assert.equal(b.bulk.runner.recover(), 3);
    for (const j of jobs) {
      const f = await b.waitFor(j, finished);
      assert.equal(f.status, 'completed');
      assert.equal(f.counts.verified, 150);
      assert.equal(f.credits_used, 150, 'each provider job counted once');
    }
    assert.deepEqual(engineB.state.calls.map((c) => c.type), ['resume', 'resume', 'resume'], 'no new submissions after restart');
    assert.deepEqual(engineB.state.calls.map((c) => c.rawId).sort(), refs.map((r) => r.r).sort());
  } finally {
    await b.close();
  }
});

test('G: a crash during the upload (no confirmed provider id) is never re-submitted automatically', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bulk-conc-crash-'));
  const engine = createFakeEngine();
  const t = await startApp({ engine, dbFile: join(dir, 'bulk.sqlite'), storageDir: join(dir, 'files') });
  try {
    const j = await t.newJob('alice', { n: 100, extra: { start: false } });
    // State left by a process that died after starting the upload, before the provider answered.
    t.bulk.db.run(
      "UPDATE bulk_verification_batches SET status = 'processing', submission_state = 'submitting', lease_owner = 'dead', lease_expires_at = ? WHERE job_id = ?",
      new Date(Date.now() - 1000).toISOString(), j.id,
    );
    t.bulk.db.run("UPDATE bulk_verification_jobs SET status = 'processing' WHERE id = ?", j.id);
    t.bulk.runner.recover();
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'failed');
    assert.equal(f.batches[0].error_kind, 'provider');
    assert.match(f.batches[0].error_message, /not sent again automatically/);
    assert.equal(engine.state.calls.length, 0, 'nothing re-submitted');

    // The user decides to submit again: exactly one new provider job.
    await t.api.post(`/bulk-verification/jobs/${j.id}/batches/${f.batches[0].id}/retry`, {}, { owner: 'alice' });
    assert.equal((await t.waitFor(j, finished)).status, 'completed');
    assert.equal(engine.state.calls.filter((c) => c.type === 'create').length, 1);
  } finally {
    await t.close();
  }
});

test('G: an upload the provider did not confirm (timeout) fails the batch without an automatic retry', async () => {
  const engine = createFakeEngine();
  engine.state.createErrors.push(Object.assign(new Error('MillionVerifier did not confirm the upload.'), { status: 502, code: 'submission_unconfirmed' }));
  const t = await startApp({ engine });
  try {
    const j = await t.newJob('alice', { n: 50 });
    const f = await t.waitFor(j, finished);
    assert.equal(f.status, 'failed');
    assert.equal(engine.state.calls.length, 1, 'one attempt only (transient errors are retried, this one is not)');
    assert.equal(t.bulk.db.get('SELECT submission_state s FROM bulk_verification_batches WHERE job_id = ?', j.id).s, 'submitting');
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------- H

test('H: batch claiming — a leased batch is never taken by a second worker; different batches run concurrently', async () => {
  const engine = createFakeEngine();
  const t = await startApp({ engine, runner: { batchConcurrency: 3, leaseMs: 300 } });
  try {
    const held = new Set(['alice']);
    holdOwners(engine, held);
    const j = await t.newJob('alice', { n: 400, batch: 100 }); // 4 batches, 3 workers
    const running = await t.waitFor(j, (x) => x.batches.filter((b) => b.status === 'processing').length === 3);
    assert.deepEqual(running.batches.map((b) => b.status), ['processing', 'processing', 'processing', 'pending']);
    assert.equal(engine.state.active.size, 3, 'three batches of one job in flight');
    held.clear();
    assert.equal((await t.waitFor(j, finished)).status, 'completed');
    // Every batch was submitted exactly once.
    const perBatch = new Map();
    for (const c of engine.state.calls.filter((x) => x.type === 'create')) {
      const k = c.filename.match(/_batch_(\d+)_/)[1];
      perBatch.set(k, (perBatch.get(k) || 0) + 1);
    }
    assert.deepEqual([...perBatch.values()], [1, 1, 1, 1]);
  } finally {
    await t.close();
  }
});

test('H: a batch leased by another (live) process is skipped until its lease expires, then taken over', async () => {
  const engine = createFakeEngine();
  const t = await startApp({ engine, runner: { leaseMs: 400 } });
  try {
    const j = await t.newJob('alice', { n: 200, batch: 100, extra: { start: false } });
    const until = new Date(Date.now() + 600).toISOString();
    t.bulk.db.run("UPDATE bulk_verification_batches SET status = 'processing', lease_owner = 'other-process', lease_expires_at = ? WHERE job_id = ? AND batch_number = 1", until, j.id);
    t.bulk.db.run("UPDATE bulk_verification_jobs SET status = 'queued' WHERE id = ?", j.id);
    assert.equal(t.bulk.runner.isActive(j.id), true, 'a live lease counts as active (pause/cancel stay safe)');
    t.bulk.runner.enqueue(j.id);
    const mid = await t.waitFor(j, (x) => x.batches[1].status === 'completed');
    assert.equal(mid.batches[0].status, 'processing', 'not stolen while the other lease is valid');
    assert.equal(engine.state.calls.length, 1);
    const f = await t.waitFor(j, finished, 10_000);
    assert.equal(f.status, 'completed');
    assert.equal(engine.state.calls.length, 2, 'taken over once, after expiry');
  } finally {
    await t.close();
  }
});

test('H: two runner processes on one database never process the same batch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bulk-conc-2proc-'));
  const dbFile = join(dir, 'bulk.sqlite');
  const storageDir = join(dir, 'files');
  const e1 = createFakeEngine({ polls: 3 });
  const e2 = createFakeEngine({ polls: 3 });
  const p1 = await startApp({ engine: e1, dbFile, storageDir, runner: { batchConcurrency: 2 } });
  const p2 = await startApp({ engine: e2, dbFile, storageDir, runner: { batchConcurrency: 2 } });
  try {
    const jobs = await Promise.all(owners.map((o) => p1.newJob(o, { n: 400, batch: 100, extra: { start: false } })));
    for (const j of jobs) {
      await p1.api.post(`/bulk-verification/jobs/${j.id}/start`, {}, { owner: j.owner });
      p2.bulk.runner.enqueue(j.id); // the second process works on the same jobs
    }
    for (const j of jobs) assert.equal((await p1.waitFor(j, finished, 20_000)).status, 'completed');
    const submitted = [...e1.state.calls, ...e2.state.calls].filter((c) => c.type === 'create').map((c) => c.filename);
    assert.equal(submitted.length, 12, '3 jobs x 4 batches');
    assert.equal(new Set(submitted).size, 12, 'no batch submitted twice');
    assert.ok(e1.state.calls.length > 0 && e2.state.calls.length > 0, 'both processes did work');
  } finally {
    await p2.close();
    await p1.close();
  }
});

// ---------------------------------------------------------------------------- I

test('I: MillionVerifier and NeverBounce jobs run side by side with their own provider job ids, results and limits', async () => {
  const realFetch = globalThis.fetch;
  const mvFiles = new Map();
  const nbJobs = new Map();
  let mvSeq = 500;
  let nbSeq = 7000;
  let mvInFlight = 0;
  let mvMaxInFlight = 0;
  const calls = { mvUpload: 0, nbCreate: 0 };
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.hostname === 'bulkapi.millionverifier.com') {
      mvInFlight += 1;
      mvMaxInFlight = Math.max(mvMaxInFlight, mvInFlight);
      try {
        await sleep(5);
        if (u.pathname.endsWith('/upload')) {
          calls.mvUpload += 1;
          const emails = Papa.parse(await init.body.get('file_contents').text(), { header: true, skipEmptyLines: true }).data.map((r) => r.email);
          const id = String(++mvSeq);
          mvFiles.set(id, emails);
          return Response.json({ file_id: id, status: 'in_queue_to_start', error: '' });
        }
        const id = u.searchParams.get('file_id');
        const emails = mvFiles.get(id);
        if (u.pathname.endsWith('/fileinfo')) {
          return Response.json({ file_id: id, status: 'finished', percent: 100, total_rows: emails.length, verified: emails.length, credit: emails.length, ok: emails.length, error: '' });
        }
        if (u.pathname.endsWith('/download')) {
          return new Response(Papa.unparse({ fields: ['email', 'result', 'free', 'role'], data: emails.map((e) => [e, 'ok', 'no', 'no']) }), { headers: { 'content-type': 'text/csv' } });
        }
      } finally {
        mvInFlight -= 1;
      }
    }
    if (u.hostname === 'api.neverbounce.com') {
      const body = init?.body ? JSON.parse(init.body) : {};
      if (u.pathname.endsWith('/jobs/create')) {
        calls.nbCreate += 1;
        const id = ++nbSeq;
        nbJobs.set(String(id), body.input);
        return Response.json({ status: 'success', job_id: id });
      }
      const input = nbJobs.get(u.searchParams.get('job_id') ?? String(body.job_id));
      if (u.pathname.endsWith('/jobs/status')) {
        return Response.json({ status: 'success', job_status: 'complete', percent_complete: 100, total: { records: input.length, processed: input.length, billable: input.length, valid: input.length } });
      }
      if (u.pathname.endsWith('/jobs/results')) {
        return Response.json({ status: 'success', total_pages: 1, results: input.map((r) => ({ data: { id: r.id, email: r.email }, verification: { result: 'invalid', flags: [] } })) });
      }
      if (u.pathname.endsWith('/jobs/start')) return Response.json({ status: 'success' });
    }
    if (u.hostname.endsWith('millionverifier.com') || u.hostname.endsWith('neverbounce.com')) throw new Error(`unexpected provider call ${u.href}`);
    return realFetch(url, init);
  };
  // Real engine (registry off -> the service path), real adapters; MillionVerifier limited to 1 request at a time.
  const t = await startApp({ engine: null, env: { ...LIVE, MILLIONVERIFIER_MAX_CONCURRENT_REQUESTS: '1' } });
  try {
    const [mv1, nb, mv2] = await Promise.all([
      t.newJob('alice', { n: 150, extra: { verification: { provider: 'millionverifier' } } }),
      t.newJob('bob', { n: 150, extra: { verification: { provider: 'neverbounce' } } }),
      t.newJob('carol', { n: 120, extra: { verification: { provider: 'millionverifier' } } }),
    ]);
    const [fmv1, fnb, fmv2] = await Promise.all([mv1, nb, mv2].map((j) => t.waitFor(j, finished, 20_000)));
    for (const f of [fmv1, fnb, fmv2]) assert.equal(f.status, 'completed', JSON.stringify(f.batches.map((b) => b.error_message)));
    assert.equal(fnb.configuration.provider, 'neverbounce');
    assert.deepEqual(fnb.batches.map((b) => b.provider), ['neverbounce', 'neverbounce']);
    assert.deepEqual(fmv1.batches.map((b) => b.provider), ['millionverifier', 'millionverifier']);
    // Results are associated with the right provider + job.
    assert.equal(fnb.counts.invalid, 150);
    assert.equal(fmv1.counts.valid, 150);
    assert.equal(fmv2.counts.valid, 120);
    assert.equal(calls.mvUpload, 4); // 2 batches + 2 batches
    assert.equal(calls.nbCreate, 2);
    assert.equal(mvMaxInFlight, 1, 'MillionVerifier request limit respected across concurrent jobs');
    assert.deepEqual([fmv1.credits_used, fnb.credits_used, fmv2.credits_used], [150, 150, 120]);
  } finally {
    globalThis.fetch = realFetch;
    await t.close();
  }
});

test('I: the provider limiter queues (never drops) requests and keeps the per-second cap', async () => {
  const lim = createRateLimiter({ maxConcurrent: 2, perSecond: 5 });
  let active = 0;
  let maxActive = 0;
  const startedAt = [];
  const t0 = Date.now();
  const out = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      lim.schedule(async () => {
        startedAt.push(Date.now() - t0);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(10);
        active -= 1;
        return i;
      }),
    ),
  );
  assert.deepEqual(out, Array.from({ length: 12 }, (_, i) => i));
  assert.equal(maxActive, 2);
  for (let i = 5; i < startedAt.length; i++) assert.ok(startedAt[i] - startedAt[i - 5] >= 990, `start ${i} respects 5/s`);
  await assert.rejects(lim.schedule(async () => { throw new Error('boom'); }), /boom/);
});

// ---------------------------------------------------------------------------- J

test('J: credit integrity — per-job attribution under concurrency, no double count on refresh, retry or restart', async () => {
  const engine = createFakeEngine();
  engine.state.failEmails = new Set(['bob7@example.com', 'bob8@example.com']); // 2 unfinished in bob's job
  const t = await startApp({ engine });
  try {
    const [a, b, c] = await Promise.all([t.newJob('alice', { n: 120 }), t.newJob('bob', { n: 150 }), t.newJob('carol', { n: 90 })]);
    const [fa, fb, fc] = await Promise.all([a, b, c].map((j) => t.waitFor(j, finished)));
    assert.equal(fa.credits_used, 120);
    assert.equal(fb.credits_used, 150); // provider charged for all 150 it received
    assert.equal(fc.credits_used, 90);
    assert.equal(fb.status, 'completed_with_errors');

    // Polling / refreshing never changes credits.
    for (let i = 0; i < 5; i++) await t.job(a);
    assert.equal((await t.job(a)).credits_used, 120);

    // Retrying bob's batch re-sends only its 2 failed records: +2 credits for bob, nobody else.
    engine.state.failEmails.clear();
    const batch = fb.batches.find((x) => x.failed_count > 0);
    await t.api.post(`/bulk-verification/jobs/${b.id}/batches/${batch.id}/retry`, {}, { owner: 'bob' });
    const rb = await t.waitFor(b, (x) => x.status === 'completed');
    assert.equal(rb.credits_used, 152);
    assert.equal((await t.job(a)).credits_used, 120);
    assert.equal((await t.job(c)).credits_used, 90);
    // Owners only see their own jobs.
    assert.equal((await t.api.get(`/bulk-verification/jobs/${b.id}`, { owner: 'alice' })).status, 404);
  } finally {
    await t.close();
  }
});
