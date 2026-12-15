/**
 * User-facing job labels (display_name): naming rules, rename API, owner isolation, jobs created
 * before display names existed, and proof that internal identifiers (job id, job_name used in file
 * names, Job_YYYYMMDD_NNN folder) and job controls are unaffected by a rename.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { openBulkDatabase } from '../src/bulk/db.js';
import { displayNameFor, fallbackDisplayName, humanizeFilename, jobDisplayName } from '../src/bulk/naming.js';
import { createFakeEngine } from './helpers/fakeEngine.js';
import { leadsCsv } from './helpers/leads.js';

const quiet = { info() {}, warn() {}, error() {} };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const today = () => {
  const d = new Date();
  return { md: `${MONTHS[d.getMonth()]} ${d.getDate()}`, y: d.getFullYear() };
};

async function startApp({ engine = createFakeEngine() } = {}) {
  const created = createApp(loadConfig({ MOCK_STARTING_CREDITS: '5000' }), {
    bulk: {
      engine,
      dbFile: ':memory:',
      storageDir: mkdtempSync(join(tmpdir(), 'bulk-naming-')),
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
    if (raw) return { status: res.status, headers: res.headers, text: await res.text() };
    return { status: res.status, body: await res.json() };
  }
  const api = {
    get: (p, o) => call('GET', p, null, o),
    post: (p, b, o) => call('POST', p, b ?? {}, o),
    patch: (p, b, o) => call('PATCH', p, b, o),
    raw: (p, o) => call('GET', p, null, { ...o, raw: true }),
  };
  async function newJob({ filename = 'customer_leads.csv', n = 300, batch = 100, owner = 'alice', extra = {} } = {}) {
    const f = await api.post('/verification-folders', { folder_name: `Dest ${Math.random().toString(36).slice(2, 8)}` }, { owner });
    assert.equal(f.status, 201, JSON.stringify(f.body));
    const imp = await api.post('/bulk-verification/import', { filename, content: leadsCsv(n) }, { owner });
    assert.equal(imp.status, 201, JSON.stringify(imp.body));
    const r = await api.post('/bulk-verification/jobs', { import_id: imp.body.import.import_id, batch_size: batch, destination_folder_id: f.body.folder.id, ...extra }, { owner });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { job: r.body.job, folderId: f.body.folder.id, imp: imp.body.import };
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
    api, engine, bulk: created.bulk, newJob, waitFor,
    async close() {
      server.close();
      await created.bulk.close();
    },
  };
}

// ------------------------------------------------------------------------------ naming rules

test('naming: display names come from the uploaded file name', () => {
  const d = new Date(2026, 11, 14);
  assert.equal(displayNameFor({ sourceFilename: 'customer_leads.csv', date: d }), 'Customer Leads – December 14');
  assert.equal(displayNameFor({ sourceFilename: 'Marketing Contacts.csv', date: d }), 'Marketing Contacts – December 14');
  assert.equal(displayNameFor({ sourceFilename: 'supplier-database_2026-12-14 (1).csv', date: d }), 'Supplier Database – December 14');
  assert.equal(displayNameFor({ sourceFilename: 'USA CRM export.csv', date: d }), 'USA CRM Export – December 14');
  assert.equal(displayNameFor({ sourceFilename: 'Campaign 2.csv', date: d }), 'Campaign 2 – December 14');
  assert.equal(humanizeFilename('Q4-leads.csv'), 'Q4 Leads');
});

test('naming: generic or missing file names fall back to a dated label', () => {
  const d = new Date(2026, 11, 15);
  for (const f of ['export.csv', 'Book1.csv', 'leads (1).csv', 'emails.CSV', '20261215.csv', 'contacts.csv', '', null, undefined]) {
    assert.equal(displayNameFor({ sourceFilename: f, date: d }), 'Email Verification – December 15, 2026', String(f));
  }
  assert.equal(fallbackDisplayName(d), 'Email Verification – December 15, 2026');
});

test('naming: a custom name always wins and is cleaned (whitespace, control characters)', () => {
  assert.equal(displayNameFor({ customName: '  Q1   Outreach\n', sourceFilename: 'customer_leads.csv' }), 'Q1 Outreach');
});

test('naming: jobs created before display names existed get a label without any write', () => {
  const created_at = new Date(2026, 11, 14, 10).toISOString();
  // automatic legacy job_name -> label from the uploaded file
  assert.equal(jobDisplayName({ display_name: null, job_name: 'customer_leads_December_14_2026', source_filename: 'customer_leads.csv', created_at }), 'Customer Leads – December 14');
  assert.equal(jobDisplayName({ display_name: null, job_name: 'export_December_14_2026', source_filename: 'export.csv', created_at }), 'Email Verification – December 14, 2026');
  // a name the user typed is kept as is
  assert.equal(jobDisplayName({ display_name: null, job_name: 'Spring outreach', source_filename: 'x.csv', created_at }), 'Spring outreach');
  // a stored display name wins
  assert.equal(jobDisplayName({ display_name: 'Renamed', job_name: 'Spring outreach' }), 'Renamed');
});

// ------------------------------------------------------------------------------ API

test('api: new jobs get a display name from the file (or a fallback); job_name and folder stay internal', async () => {
  const t = await startApp();
  try {
    const { md, y } = today();
    const a = await t.newJob({ filename: 'customer_leads.csv', extra: { start: false } });
    assert.equal(a.imp.suggested_display_name, `Customer Leads – ${md}`);
    assert.equal(a.job.display_name, `Customer Leads – ${md}`);
    assert.match(a.job.job_name, /^customer_leads_[A-Z][a-z]+_\d+_\d{4}$/, 'internal job_name format unchanged');
    assert.match(a.job.job_folder.folder_name, /^Job_\d{8}_\d{3}$/, 'job folder keeps its technical name');

    const b = await t.newJob({ filename: 'export.csv', extra: { start: false } });
    assert.equal(b.job.display_name, `Email Verification – ${md}, ${y}`);

    const c = await t.newJob({ filename: 'export.csv', extra: { start: false, job_name: 'Supplier Database' } });
    assert.equal(c.job.display_name, 'Supplier Database');
    assert.equal(c.job.job_name, 'Supplier Database');

    // The Files listing shows the label for job folders and keeps the technical folder name alongside.
    const folder = (await t.api.get(`/verification-folders/${a.folderId}`)).body;
    const jf = folder.subfolders.find((f) => f.id === a.job.job_folder.id);
    assert.equal(jf.display_name, `Customer Leads – ${md}`);
    assert.equal(jf.job_id, a.job.id);
    assert.match(jf.folder_name, /^Job_\d{8}_\d{3}$/);
    const plain = (await t.api.get('/verification-folders')).body.folders.find((f) => f.id === a.folderId);
    assert.equal(plain.display_name, plain.folder_name, 'ordinary folders show their own name');
    assert.equal(plain.job_id, null);
  } finally {
    await t.close();
  }
});

test('api: rename changes only the label — ids, job_name, folder, files and downloads are unchanged', async () => {
  const t = await startApp();
  try {
    const { job, folderId } = await t.newJob({ filename: 'customer_leads.csv' });
    const done = await t.waitFor(job.id, (j) => j.status === 'completed');
    const before = (await t.api.get(`/bulk-verification/jobs/${job.id}`)).body.job;
    const dlBefore = await t.api.raw(`/bulk-verification/jobs/${job.id}/download`);
    assert.equal(dlBefore.status, 200);

    const r = await t.api.patch(`/bulk-verification/jobs/${job.id}`, { display_name: '  Marketing   Contacts – December 15 ' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.job.display_name, 'Marketing Contacts – December 15');

    const after = (await t.api.get(`/bulk-verification/jobs/${job.id}`)).body.job;
    assert.equal(after.display_name, 'Marketing Contacts – December 15');
    for (const k of ['id', 'job_name', 'status', 'source_filename', 'created_at', 'total_eligible', 'credits_used']) assert.deepEqual(after[k], before[k], k);
    assert.deepEqual(after.counts, before.counts);
    assert.deepEqual(after.job_folder, before.job_folder, 'job folder name and path unchanged');
    assert.deepEqual(after.files, before.files);
    assert.deepEqual(after.batches.map((b) => [b.id, b.status, b.output_file?.file_name]), done.batches.map((b) => [b.id, b.status, b.output_file?.file_name]));

    const dlAfter = await t.api.raw(`/bulk-verification/jobs/${job.id}/download`);
    assert.equal(dlAfter.status, 200);
    assert.equal(dlAfter.headers.get('content-disposition'), dlBefore.headers.get('content-disposition'), 'download file name unchanged');
    assert.equal(dlAfter.text, dlBefore.text, 'download content unchanged');

    // Shown everywhere the job is listed
    const list = (await t.api.get('/bulk-verification/jobs')).body;
    assert.equal(list.jobs.find((j) => j.id === job.id).display_name, 'Marketing Contacts – December 15');
    const found = (await t.api.get('/bulk-verification/jobs?search=Marketing')).body;
    assert.deepEqual(found.jobs.map((j) => j.id), [job.id]);
    const fd = (await t.api.get(`/verification-folders/${job.job_folder.id}`)).body;
    assert.equal(fd.job.display_name, 'Marketing Contacts – December 15');
    assert.equal(fd.folder.display_name, 'Marketing Contacts – December 15');
    assert.equal(fd.breadcrumb.at(-1).display_name, 'Marketing Contacts – December 15');
    assert.match(fd.breadcrumb.at(-1).folder_name, /^Job_\d{8}_\d{3}$/);
    const parent = (await t.api.get(`/verification-folders/${folderId}`)).body;
    assert.equal(parent.subfolders[0].display_name, 'Marketing Contacts – December 15');
  } finally {
    await t.close();
  }
});

test('api: empty, blank, missing and over-long names are rejected and nothing changes', async () => {
  const t = await startApp();
  try {
    const { job } = await t.newJob({ extra: { start: false } });
    for (const body of [{ display_name: '' }, { display_name: '   \n ' }, {}, { display_name: null }, { display_name: 'x'.repeat(121) }]) {
      const r = await t.api.patch(`/bulk-verification/jobs/${job.id}`, body);
      assert.equal(r.status, 422, JSON.stringify(body));
      assert.equal(r.body.success, false);
      assert.equal(r.body.error.code, 'invalid_display_name');
    }
    assert.equal((await t.api.get(`/bulk-verification/jobs/${job.id}`)).body.job.display_name, job.display_name);
    assert.equal((await t.api.patch(`/bulk-verification/jobs/${job.id}`, { display_name: 'x'.repeat(120) })).status, 200);
  } finally {
    await t.close();
  }
});

test('api: owners cannot rename (or see) each other\'s jobs', async () => {
  const t = await startApp();
  try {
    const { job } = await t.newJob({ owner: 'alice', extra: { start: false } });
    const r = await t.api.patch(`/bulk-verification/jobs/${job.id}`, { display_name: 'Hijacked' }, { owner: 'bob' });
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'job_not_found');
    assert.equal((await t.api.get(`/bulk-verification/jobs/${job.id}`)).body.job.display_name, job.display_name);
    assert.equal((await t.api.patch('/bulk-verification/jobs/does-not-exist', { display_name: 'X' })).status, 404);
    const bobFolders = (await t.api.get('/verification-folders', { owner: 'bob' })).body.folders;
    assert.equal(bobFolders.length, 0);
  } finally {
    await t.close();
  }
});

test('api: existing jobs without a display name (pre-migration rows) still list, with a derived label', async () => {
  const t = await startApp();
  try {
    const { md } = today();
    const auto = await t.newJob({ filename: 'customer_leads.csv', extra: { start: false } });
    const custom = await t.newJob({ filename: 'export.csv', extra: { start: false, job_name: 'Spring outreach' } });
    // What a job created by the previous version looks like: display_name NULL.
    t.bulk.db.run('UPDATE bulk_verification_jobs SET display_name = NULL');
    const list = (await t.api.get('/bulk-verification/jobs')).body.jobs;
    assert.equal(list.length, 2, 'no job disappears');
    assert.equal(list.find((j) => j.id === auto.job.id).display_name, `Customer Leads – ${md}`);
    assert.equal(list.find((j) => j.id === custom.job.id).display_name, 'Spring outreach');
    assert.equal(t.bulk.db.get('SELECT COUNT(*) n FROM bulk_verification_jobs WHERE display_name IS NOT NULL').n, 0, 'reading does not write');
    const fd = (await t.api.get(`/verification-folders/${auto.folderId}`)).body;
    assert.equal(fd.subfolders[0].display_name, `Customer Leads – ${md}`);
  } finally {
    await t.close();
  }
});

test('api: pause, resume, batch retry and cancel work on a renamed job', async () => {
  const engine = createFakeEngine({ polls: 20 });
  let creates = 0;
  engine.state.onCreate = () => {
    if (++creates === 3) throw Object.assign(new Error('Insufficient credits'), { status: 402, code: 'insufficient_credits' });
  };
  const t = await startApp({ engine });
  try {
    const { job } = await t.newJob({ n: 300, batch: 100 });
    assert.equal((await t.api.patch(`/bulk-verification/jobs/${job.id}`, { display_name: 'Renamed while running' })).status, 200);
    await t.waitFor(job.id, (j) => j.batches[0].status === 'processing');
    assert.equal((await t.api.post(`/bulk-verification/jobs/${job.id}/pause`)).status, 200);
    await t.waitFor(job.id, (j) => j.status === 'paused');
    assert.equal((await t.api.patch(`/bulk-verification/jobs/${job.id}`, { display_name: 'Renamed while paused' })).status, 200);
    engine.state.polls = 1;
    assert.equal((await t.api.post(`/bulk-verification/jobs/${job.id}/resume`)).status, 200);
    const failed = await t.waitFor(job.id, (j) => j.status === 'failed');
    assert.equal(failed.display_name, 'Renamed while paused');
    assert.equal((await t.api.post(`/bulk-verification/jobs/${job.id}/batches/${failed.batches[2].id}/retry`)).status, 200);
    const final = await t.waitFor(job.id, (j) => j.status === 'completed');
    assert.equal(final.counts.verified, 300);
    assert.equal(final.display_name, 'Renamed while paused');
    assert.equal(final.id, job.id);
    assert.equal(final.job_name, job.job_name);

    const other = await t.newJob({ n: 200, batch: 100, extra: { start: false } });
    await t.api.patch(`/bulk-verification/jobs/${other.job.id}`, { display_name: 'To be cancelled' });
    const c = await t.api.post(`/bulk-verification/jobs/${other.job.id}/cancel`);
    assert.equal(c.status, 200);
    assert.equal(c.body.job.status, 'cancelled');
    assert.equal(c.body.job.display_name, 'To be cancelled');
  } finally {
    await t.close();
  }
});

test('database: migration 4 only adds a nullable display_name column', () => {
  const db = openBulkDatabase(':memory:', { logger: quiet });
  const cols = db.all("SELECT name, \"notnull\" nn, dflt_value d FROM pragma_table_info('bulk_verification_jobs') WHERE name = 'display_name'");
  assert.deepEqual(cols.map((c) => ({ ...c })), [{ name: 'display_name', nn: 0, d: null }]);
  assert.ok(db.migrations().some((m) => m.id === 4));
  db.close();
});
