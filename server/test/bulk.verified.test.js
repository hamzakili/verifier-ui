/**
 * Verified-only export: only deliverable ("valid") records, original columns kept, aggregated across
 * batches (per job) and across jobs (per folder), header-only when nothing is verified, owner-scoped,
 * available for older jobs (built from the stored results), and existing output files unchanged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Papa from 'papaparse';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { VERIFIED_STATUSES, isGeneratedFileName } from '../src/bulk/exporter.js';
import { createFakeEngine } from './helpers/fakeEngine.js';

const quiet = { info() {}, warn() {}, error() {} };

async function startApp({ engine = createFakeEngine() } = {}) {
  const storageDir = mkdtempSync(join(tmpdir(), 'bulk-verified-'));
  const created = createApp(loadConfig({ MOCK_STARTING_CREDITS: '50000' }), {
    bulk: {
      engine,
      dbFile: ':memory:',
      storageDir,
      resolveOwner: (req) => req.get('x-owner') ?? 'alice',
      logger: quiet,
      runner: { pollMs: 5, verifyBackoffMs: [20, 20, 20], exportBackoffMs: [5, 5, 5], registryBackoffMs: 20, registryMaxBackoffMs: 40 },
    },
  });
  const server = await new Promise((r) => {
    const s = created.app.listen(0, () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function call(method, path, body, { owner = 'alice', raw = false } = {}) {
    const headers = { 'x-verifier-mode': 'mock', 'x-owner': owner, ...(body ? { 'content-type': 'application/json' } : {}) };
    const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (raw) {
      const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());
      return { status: res.status, headers: res.headers, text, body: res.status >= 400 ? JSON.parse(text) : null };
    }
    return { status: res.status, body: await res.json() };
  }
  const api = {
    get: (p, o) => call('GET', p, null, o),
    post: (p, b, o) => call('POST', p, b ?? {}, o),
    patch: (p, b, o) => call('PATCH', p, b, o),
    del: (p, o) => call('DELETE', p, null, o),
    raw: (p, o) => call('GET', p, null, { ...o, raw: true }),
  };
  async function folder(name, { parent = null, owner = 'alice' } = {}) {
    const r = await api.post('/verification-folders', { folder_name: name, parent_folder_id: parent }, { owner });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.folder;
  }
  async function newJob({ dest, csv, batch = 100, owner = 'alice', filename = 'leads.csv', name } = {}) {
    const imp = await api.post('/bulk-verification/import', { filename, content: csv }, { owner });
    assert.equal(imp.status, 201, JSON.stringify(imp.body));
    const r = await api.post('/bulk-verification/jobs', { import_id: imp.body.import.import_id, batch_size: batch, destination_folder_id: dest, ...(name ? { job_name: name } : {}) }, { owner });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.job;
  }
  async function waitFor(jobId, pred, { owner = 'alice', timeout = 10_000 } = {}) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      last = (await api.get(`/bulk-verification/jobs/${jobId}/progress`, { owner })).body.job;
      if (pred(last)) return last;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out; last status ${last?.status}`);
  }
  return {
    api, engine, bulk: created.bulk, folder, newJob, waitFor,
    async close() {
      server.close();
      await created.bulk.close();
    },
  };
}

/** Parse a downloaded CSV (BOM + CRLF) into { fields, rows }. */
function parseCsv(text) {
  assert.equal(text.charCodeAt(0), 0xfeff, 'UTF-8 BOM for Excel');
  const p = Papa.parse(text.slice(1), { header: true, skipEmptyLines: true });
  assert.deepEqual(p.errors, []);
  return { fields: p.meta.fields, rows: p.data };
}

// Rows: 2 valid, then one of every other outcome, a duplicate of a valid row, an empty and a malformed email.
const MIXED = [
  'first_name,email,company,notes',
  'Ann,ann@example.com,Acme,=cmd',
  'Bob,invalid.bob@example.com,Acme,',
  'Cid,catchall.cid@example.com,Beta,',
  'Dee,dee@mailinator.com,Beta,',
  'Eve,unknown.eve@example.com,Gamma,',
  'Fay,fay@example.com,Gamma,vip',
  'Ann again,ANN@example.com,Acme,dup',
  'Nobody,,None,',
  'Bad,not-an-email,None,',
].join('\n');

test('verified-only: only deliverable records, original columns kept, saved with the other files (existing files unchanged)', async () => {
  assert.deepEqual(VERIFIED_STATUSES, ['valid']);
  const t = await startApp();
  try {
    const dest = await t.folder('Clients');
    const job = await t.newJob({ dest: dest.id, csv: MIXED, name: 'Mixed run' });
    const done = await t.waitFor(job.id, (j) => j.status === 'completed');
    assert.deepEqual([done.counts.valid, done.counts.invalid, done.counts.catchall, done.counts.disposable, done.counts.unknown], [2, 1, 1, 1, 1]);
    assert.equal(done.actions.can_download_verified, true);

    // Saved in the job folder next to the existing outputs, which are unchanged.
    const listing = (await t.api.get(`/verification-folders/${done.job_folder.id}`)).body.files;
    assert.deepEqual(listing.map((f) => f.file_name).sort(), ['all_results.csv', 'batch_001_verified.csv', 'verification_summary.csv', 'verified_only.csv']);
    const vf = listing.find((f) => f.kind === 'verified_only');
    assert.equal(vf.row_count, 2);
    const all = parseCsv((await t.api.raw(`/verification-files/${listing.find((f) => f.kind === 'all_results').id}/download`)).text);
    assert.equal(all.rows.length, 9, 'all_results.csv still has every imported row');

    // Download from Folders / Files (file id) and from the job (dedicated endpoint): same content.
    const viaFile = await t.api.raw(`/verification-files/${vf.id}/download`);
    const viaJob = await t.api.raw(`/bulk-verification/jobs/${job.id}/download/verified-only`);
    assert.equal(viaFile.status, 200);
    assert.equal(viaJob.status, 200);
    assert.equal(viaJob.text, viaFile.text);
    assert.match(viaJob.headers.get('content-disposition'), /filename="Mixed_run_verified_only\.csv"/);
    assert.equal(viaJob.headers.get('cache-control'), 'private, no-store');
    assert.equal(viaJob.headers.get('x-row-count'), '2');

    const { fields, rows } = parseCsv(viaJob.text);
    assert.deepEqual(fields.slice(0, 4), ['first_name', 'email', 'company', 'notes'], 'original columns first, in order');
    assert.deepEqual(fields, all.fields, 'same columns as all_results.csv');
    assert.deepEqual(rows.map((r) => r.email), ['ann@example.com', 'fay@example.com'], 'valid only, original order, duplicate not repeated');
    assert.ok(rows.every((r) => r.verification_status === 'valid' && r.is_valid === 'true'));
    assert.equal(rows[0].notes, "'=cmd", 'formula cells stay neutralized');
    assert.equal(rows[1].notes, 'vip');
  } finally {
    await t.close();
  }
});

test('verified-only: aggregated across every batch of a multi-batch job', async () => {
  const t = await startApp();
  try {
    const dest = await t.folder('Big');
    // 250 rows in 3 batches; every 5th row is invalid, every 7th catch-all.
    const csv = ['email,name', ...Array.from({ length: 250 }, (_, i) => `${i % 5 === 0 ? 'invalid' : i % 7 === 0 ? 'catchall' : 'u'}${i}@example.com,N${i}`)].join('\n');
    const job = await t.newJob({ dest: dest.id, csv });
    const done = await t.waitFor(job.id, (j) => j.status === 'completed');
    assert.equal(done.batches.length, 3);
    const expected = Array.from({ length: 250 }, (_, i) => i).filter((i) => i % 5 !== 0 && i % 7 !== 0).map((i) => `u${i}@example.com`);
    const { rows } = parseCsv((await t.api.raw(`/bulk-verification/jobs/${job.id}/download/verified-only`)).text);
    assert.equal(rows.length, done.counts.valid);
    assert.deepEqual(rows.map((r) => r.email), expected, 'rows from batches 1, 2 and 3, in original order');
  } finally {
    await t.close();
  }
});

test('verified-only: an empty verified set gives a valid header-only CSV (no crash)', async () => {
  const t = await startApp();
  try {
    const dest = await t.folder('Nothing good');
    const csv = ['email,name', 'invalid1@example.com,A', 'catchall2@example.com,B', 'x@mailinator.com,C'].join('\n');
    const job = await t.newJob({ dest: dest.id, csv });
    const done = await t.waitFor(job.id, (j) => j.status === 'completed');
    assert.equal(done.counts.valid, 0);
    const vf = done.files.find((f) => f.kind === 'verified_only');
    assert.equal(vf.row_count, 0);
    const r = await t.api.raw(`/bulk-verification/jobs/${job.id}/download/verified-only`);
    assert.equal(r.status, 200);
    const { fields, rows } = parseCsv(r.text);
    assert.equal(rows.length, 0);
    assert.deepEqual(fields.slice(0, 2), ['email', 'name']);
    assert.ok(fields.includes('verification_status'));
  } finally {
    await t.close();
  }
});

test('verified-only: jobs from before this export, and jobs whose file was deleted, are built from stored results', async () => {
  const t = await startApp();
  try {
    const dest = await t.folder('Legacy');
    const job = await t.newJob({ dest: dest.id, csv: MIXED });
    const done = await t.waitFor(job.id, (j) => j.status === 'completed');
    const vf = done.files.find((f) => f.kind === 'verified_only');
    // Simulate a job finished before verified_only.csv existed: no saved file.
    assert.equal((await t.api.del(`/verification-files/${vf.id}`)).status, 200);
    const again = (await t.api.get(`/bulk-verification/jobs/${job.id}`)).body.job;
    assert.equal(again.files.some((f) => f.kind === 'verified_only'), false);
    assert.equal(again.actions.can_download_verified, true);
    const r = await t.api.raw(`/bulk-verification/jobs/${job.id}/download/verified-only`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-row-count'), '2');
    assert.deepEqual(parseCsv(r.text).rows.map((x) => x.email), ['ann@example.com', 'fay@example.com']);
    // Even after the whole results folder was deleted, the job's verified records stay downloadable.
    assert.equal((await t.api.del(`/verification-folders/${dest.id}?recursive=true`)).status, 200);
    assert.deepEqual(parseCsv((await t.api.raw(`/bulk-verification/jobs/${job.id}/download/verified-only`)).text).rows.length, 2);
  } finally {
    await t.close();
  }
});

test('verified-only: while a job runs, the download holds the batches verified so far', async () => {
  const engine = createFakeEngine();
  let creates = 0;
  engine.state.holdIf = () => ++creates >= 2; // batch 1 finishes, batch 2 keeps running
  const t = await startApp({ engine });
  try {
    const dest = await t.folder('Live');
    const csv = ['email', ...Array.from({ length: 150 }, (_, i) => `p${i}@example.com`)].join('\n');
    const job = await t.newJob({ dest: dest.id, csv });
    const running = await t.waitFor(job.id, (j) => j.batches[0].status === 'completed' && j.status === 'processing');
    assert.equal(running.actions.can_download_verified, true);
    const { rows } = parseCsv((await t.api.raw(`/bulk-verification/jobs/${job.id}/download/verified-only`)).text);
    assert.equal(rows.length, 100, 'batch 1 only');
    assert.equal(rows[99].email, 'p99@example.com');
  } finally {
    await t.close();
  }
});

test('verified-only (folder): combines every job in the folder tree; columns merged, addresses once, other folders and owners excluded', async () => {
  const t = await startApp();
  try {
    const parent = await t.folder('12.14.26');
    const child = await t.folder('Restaurants', { parent: parent.id });
    const other = await t.folder('Other');
    const j1 = await t.newJob({ dest: parent.id, csv: ['email,first_name', 'a@example.com,A', 'b@example.com,B', 'invalid.c@example.com,C'].join('\n'), name: 'First' });
    await t.waitFor(j1.id, (j) => j.status === 'completed');
    const j2 = await t.newJob({ dest: child.id, csv: ['email,city', 'B@example.com,Paris', 'd@example.com,Rome'].join('\n'), name: 'Second' });
    await t.waitFor(j2.id, (j) => j.status === 'completed');
    const j3 = await t.newJob({ dest: other.id, csv: ['email', 'z@example.com'].join('\n') });
    await t.waitFor(j3.id, (j) => j.status === 'completed');
    // Another owner's job in a same-named folder.
    const bobs = await t.folder('12.14.26', { owner: 'bob' });
    const jb = await t.newJob({ dest: bobs.id, csv: ['email', 'bob@example.com'].join('\n'), owner: 'bob' });
    await t.waitFor(jb.id, (j) => j.status === 'completed', { owner: 'bob' });

    const detail = (await t.api.get(`/verification-folders/${parent.id}`)).body;
    assert.equal(detail.verified_only.job_count, 2);
    const r = await t.api.raw(`/verification-folders/${parent.id}/download/verified-only`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /filename="12\.14\.26_verified_only\.csv"/);
    const { fields, rows } = parseCsv(r.text);
    assert.deepEqual(fields.slice(0, 2), ['email', 'first_name']);
    assert.ok(fields.includes('city'), 'columns of both jobs');
    assert.equal(fields[fields.length - 1], 'source_job');
    assert.deepEqual(rows.map((x) => x.email.toLowerCase()), ['a@example.com', 'b@example.com', 'd@example.com'], 'b@ once; invalid, Other and bob excluded');
    const b = rows.find((x) => x.email.toLowerCase() === 'b@example.com');
    assert.equal(b.source_job, 'Second', 'most recent verification of a shared address');
    assert.equal(b.city, 'Paris');

    // The subfolder alone, an empty folder, another owner.
    assert.equal(parseCsv((await t.api.raw(`/verification-folders/${child.id}/download/verified-only`)).text).rows.length, 2);
    const empty = await t.folder('Empty');
    const none = await t.api.raw(`/verification-folders/${empty.id}/download/verified-only`);
    assert.equal(none.status, 404);
    assert.equal(none.body.error.code, 'no_verification_jobs');
    assert.equal((await t.api.get(`/verification-folders/${empty.id}`)).body.verified_only.job_count, 0);
    assert.equal((await t.api.raw(`/verification-folders/${parent.id}/download/verified-only`, { owner: 'bob' })).status, 404);
    assert.equal((await t.api.raw(`/bulk-verification/jobs/${j1.id}/download/verified-only`, { owner: 'bob' })).status, 404);
  } finally {
    await t.close();
  }
});

test('verified-only: the file name is reserved, and a renamed verified_only.csv downloads under its new name', async () => {
  assert.equal(isGeneratedFileName('verified_only.csv'), true);
  const t = await startApp();
  try {
    const dest = await t.folder('Names');
    const job = await t.newJob({ dest: dest.id, csv: MIXED });
    const done = await t.waitFor(job.id, (j) => j.status === 'completed');
    const batchFile = done.batches[0].output_file.id;
    assert.equal((await t.api.patch(`/verification-files/${batchFile}`, { file_name: 'verified_only.csv' })).status, 422);
    const vf = done.files.find((f) => f.kind === 'verified_only');
    assert.equal((await t.api.patch(`/verification-files/${vf.id}`, { file_name: 'Deliverable leads' })).status, 200);
    const r = await t.api.raw(`/bulk-verification/jobs/${job.id}/download/verified-only`);
    assert.match(r.headers.get('content-disposition'), /filename="Deliverable leads\.csv"/);
  } finally {
    await t.close();
  }
});
