/**
 * Edit / delete for folders and result files: rename keeps ids and links, delete explains and asks
 * before removing contents, folders used by jobs and files of running jobs are protected, owners are
 * isolated, invalid names and path tricks are rejected, and stored bytes are cleaned up safely.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createStorage, isGeneratedFileName } from '../src/bulk/exporter.js';
import { validateFileName } from '../src/bulk/folders.js';
import { createFakeEngine } from './helpers/fakeEngine.js';
import { leadsCsv } from './helpers/leads.js';

const errors = [];
const quiet = { info() {}, warn() {}, error: (m) => errors.push(m) };

async function startApp({ engine = createFakeEngine() } = {}) {
  const storageDir = mkdtempSync(join(tmpdir(), 'bulk-files-'));
  const created = createApp(loadConfig({ MOCK_STARTING_CREDITS: '5000' }), {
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
    if (raw) return { status: res.status, headers: res.headers, text: await res.text() };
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
  async function newJob({ dest, n = 200, batch = 100, owner = 'alice' } = {}) {
    const imp = await api.post('/bulk-verification/import', { filename: 'customer_leads.csv', content: leadsCsv(n) }, { owner });
    assert.equal(imp.status, 201, JSON.stringify(imp.body));
    const r = await api.post('/bulk-verification/jobs', { import_id: imp.body.import.import_id, batch_size: batch, destination_folder_id: dest }, { owner });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.job;
  }
  async function waitFor(jobId, pred, { timeout = 10_000 } = {}) {
    const end = Date.now() + timeout;
    let last;
    while (Date.now() < end) {
      last = (await api.get(`/bulk-verification/jobs/${jobId}/progress`)).body.job;
      if (pred(last)) return last;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timed out; last status ${last?.status}`);
  }
  const stored = (fileId) => {
    const f = created.bulk.db.get('SELECT storage_key FROM verification_files WHERE id = ?', fileId);
    return f ? join(storageDir, ...f.storage_key.split('/')) : null;
  };
  return {
    api, engine, bulk: created.bulk, storageDir, folder, newJob, waitFor, stored,
    async close() {
      server.close();
      await created.bulk.close();
    },
  };
}

async function completedJob(t) {
  const dest = await t.folder('Clients');
  const job = await t.newJob({ dest: dest.id });
  const done = await t.waitFor(job.id, (j) => j.status === 'completed');
  return { dest, job: done };
}

// ------------------------------------------------------------------------------ folders: rename

test('folders: rename keeps the id, files and job links; paths update everywhere; refresh shows it', async () => {
  const t = await startApp();
  try {
    const { dest, job } = await completedJob(t);
    const child = await t.folder('Archive', { parent: dest.id });
    const r = await t.api.patch(`/verification-folders/${dest.id}`, { folder_name: '  Key   Accounts ' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.folder.id, dest.id);
    assert.equal(r.body.folder.folder_name, 'Key Accounts');
    // "Refresh": everything read again from the server
    const again = (await t.api.get(`/verification-folders/${dest.id}`)).body;
    assert.equal(again.folder.folder_name, 'Key Accounts');
    assert.equal(again.subfolders.length, 2, 'job folder and Archive still inside');
    assert.equal((await t.api.get(`/verification-folders/${child.id}`)).body.folder.path, 'My Verification Files / Key Accounts / Archive');
    const j = (await t.api.get(`/bulk-verification/jobs/${job.id}`)).body.job;
    assert.equal(j.destination_folder.id, dest.id);
    assert.equal(j.destination_folder.path, 'My Verification Files / Key Accounts');
    assert.equal((await t.api.raw(`/bulk-verification/jobs/${job.id}/download`)).status, 200, 'downloads unaffected');
    // description can be changed, and is kept when omitted
    await t.api.patch(`/verification-folders/${dest.id}`, { folder_name: 'Key Accounts', description: 'Top 20' });
    assert.equal((await t.api.patch(`/verification-folders/${dest.id}`, { folder_name: 'Key Accounts 2' })).body.folder.description, 'Top 20');
  } finally {
    await t.close();
  }
});

test('folders: rename rejects invalid and duplicate names, job folders and other owners', async () => {
  const t = await startApp();
  try {
    const { dest, job } = await completedJob(t);
    await t.folder('Existing');
    for (const name of ['', '   ', '../etc', 'a/b', 'a\\b', 'x'.repeat(81), '..']) {
      const r = await t.api.patch(`/verification-folders/${dest.id}`, { folder_name: name });
      assert.equal(r.status, 422, JSON.stringify(name));
      assert.equal(r.body.error.code, 'invalid_folder_name');
    }
    const dup = await t.api.patch(`/verification-folders/${dest.id}`, { folder_name: 'existing' });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'folder_exists');
    const jf = await t.api.patch(`/verification-folders/${job.job_folder.id}`, { folder_name: 'Mine now' });
    assert.equal(jf.status, 409);
    assert.equal(jf.body.error.code, 'job_folder_rename_not_allowed');
    assert.equal((await t.api.patch(`/verification-folders/${dest.id}`, { folder_name: 'Hijack' }, { owner: 'bob' })).status, 404);
    assert.equal((await t.api.get(`/verification-folders/${dest.id}`)).body.folder.folder_name, 'Clients', 'unchanged');
  } finally {
    await t.close();
  }
});

// ------------------------------------------------------------------------------ folders: delete

test('folders: empty folders delete directly; non-empty ones need confirmation and are explained first', async () => {
  const t = await startApp();
  try {
    const empty = await t.folder('Empty');
    assert.equal((await t.api.del(`/verification-folders/${empty.id}`)).status, 200);
    assert.equal((await t.api.get(`/verification-folders/${empty.id}`)).status, 404);

    const root = await t.folder('Old campaigns');
    const a = await t.folder('2024', { parent: root.id });
    await t.folder('Q1', { parent: a.id });
    // A stray file in a plain folder (not created by a job): it is listed and removed with the folder.
    const key = 'misc/notes.csv';
    await t.bulk.storage.write(key, Buffer.from('a,b\n1,2\n'));
    t.bulk.db.run(
      `INSERT INTO verification_files (id, owner_id, folder_id, kind, file_name, storage_key, size_bytes, sha256, mime_type, created_at, updated_at)
       VALUES ('stray', 'alice', ?, 'summary', 'notes.csv', ?, 8, 'x', 'text/csv', 'now', 'now')`,
      a.id, key,
    );

    const check = (await t.api.get(`/verification-folders/${root.id}/delete-check`)).body;
    assert.deepEqual([check.subfolder_count, check.file_count, check.total_bytes, check.can_delete, check.jobs.length], [2, 1, 8, true, 0]);
    assert.equal(check.ids, undefined, 'internal ids are not exposed');

    const refused = await t.api.del(`/verification-folders/${root.id}`);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'folder_not_empty');
    assert.match(refused.body.error.message, /Confirm to delete it together with its contents/);
    assert.equal((await t.api.get(`/verification-folders/${a.id}`)).status, 200, 'nothing deleted without confirmation');

    const ok = await t.api.del(`/verification-folders/${root.id}?recursive=true`);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual([ok.body.deleted_folders, ok.body.deleted_files, ok.body.storage_cleanup], [3, 1, 'done']);
    assert.equal((await t.api.get(`/verification-folders/${a.id}`)).status, 404);
    assert.equal(t.bulk.db.get("SELECT COUNT(*) n FROM verification_files WHERE id = 'stray'").n, 0);
    assert.equal(existsSync(join(t.storageDir, 'misc', 'notes.csv')), false, 'stored bytes removed');
  } finally {
    await t.close();
  }
});

test('parent folders: a folder used by a job that has not finished is never deleted, even with confirmation', async () => {
  const engine = createFakeEngine();
  let creates = 0;
  engine.state.holdIf = () => ++creates >= 2; // batch 1 finishes, batch 2 keeps the job running
  const t = await startApp({ engine });
  try {
    const parent = await t.folder('Clients root');
    const dest = await t.folder('Client A', { parent: parent.id });
    const job = await t.newJob({ dest: dest.id });
    const running = await t.waitFor(job.id, (j) => j.batches[0].output_file && j.status === 'processing');

    const check = (await t.api.get(`/verification-folders/${parent.id}/delete-check`)).body;
    assert.equal(check.can_delete, false);
    assert.deepEqual(check.jobs.map((j) => [j.id, j.role, j.finished]), [[job.id, 'destination', false]]);
    assert.match(check.reason, /used by the bulk job “Customer Leads.*has not finished/);

    for (const id of [parent.id, dest.id, running.job_folder.id]) {
      const r = await t.api.del(`/verification-folders/${id}?recursive=true`);
      assert.equal(r.status, 409, id);
      assert.equal(r.body.error.code, 'folder_in_use');
    }
    const jf = (await t.api.get(`/verification-folders/${running.job_folder.id}/delete-check`)).body;
    assert.match(jf.reason, /holds the results of the bulk job/);
    assert.deepEqual(jf.jobs.map((j) => j.role), ['results']);
    for (const id of [parent.id, dest.id, running.job_folder.id]) assert.equal((await t.api.get(`/verification-folders/${id}`)).status, 200, 'nothing deleted');
    assert.ok(existsSync(t.stored(running.batches[0].output_file.id)), 'files kept');

    // Paused, failed (resumable) and not-started jobs protect their folders too; finished ones do not.
    const other = await t.folder('Other parent');
    engine.state.holdIf = null;
    const done = await t.waitFor((await t.newJob({ dest: other.id, n: 100 })).id, (j) => j.status === 'completed');
    for (const [status, allowed] of [['paused', false], ['failed', false], ['draft', false], ['cancelled', true], ['completed_with_errors', true], ['completed', true]]) {
      t.bulk.db.run('UPDATE bulk_verification_jobs SET status = ? WHERE id = ?', status, done.id);
      assert.equal((await t.api.get(`/verification-folders/${other.id}/delete-check`)).body.can_delete, allowed, status);
    }
  } finally {
    await t.close();
  }
});

test('parent folders: rename a parent with several nested folders and job files keeps every link', async () => {
  const t = await startApp();
  try {
    const parent = await t.folder('12.14.26');
    const a = await t.folder('Bloomfield farms restaurants', { parent: parent.id });
    const b = await t.folder('DIMX', { parent: parent.id });
    const deep = await t.folder('Archive', { parent: a.id });
    const jobA = await t.waitFor((await t.newJob({ dest: a.id })).id, (j) => j.status === 'completed');
    const jobP = await t.waitFor((await t.newJob({ dest: parent.id })).id, (j) => j.status === 'completed');
    const fileIds = [...jobA.batches, ...jobP.batches].map((x) => x.output_file.id);
    const before = t.bulk.db.all('SELECT id, folder_id, storage_key FROM verification_files ORDER BY id');

    const r = await t.api.patch(`/verification-folders/${parent.id}`, { folder_name: 'December 14 leads' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.folder.id, parent.id, 'same id');
    assert.equal(r.body.folder.subfolder_count, 3, 'two folders and one job folder still inside');

    const p = (await t.api.get(`/verification-folders/${parent.id}`)).body;
    assert.deepEqual(p.subfolders.map((f) => f.id).sort(), [a.id, b.id, jobP.job_folder.id].sort());
    assert.equal((await t.api.get(`/verification-folders/${deep.id}`)).body.folder.path, 'My Verification Files / December 14 leads / Bloomfield farms restaurants / Archive');
    assert.equal((await t.api.get(`/bulk-verification/jobs/${jobA.id}`)).body.job.job_folder.path.startsWith('My Verification Files / December 14 leads / Bloomfield farms restaurants / Job_'), true);
    assert.equal((await t.api.get(`/bulk-verification/jobs/${jobP.id}`)).body.job.destination_folder.path, 'My Verification Files / December 14 leads');
    assert.deepEqual(t.bulk.db.all('SELECT id, folder_id, storage_key FROM verification_files ORDER BY id'), before, 'files, folders and storage untouched');
    for (const id of fileIds) assert.equal((await t.api.raw(`/verification-files/${id}/download`)).status, 200);
    // The children can still be renamed independently of the parent.
    assert.equal((await t.api.patch(`/verification-folders/${b.id}`, { folder_name: 'DIMX 2' })).body.folder.path, 'My Verification Files / December 14 leads / DIMX 2');
    assert.equal((await t.api.get(`/verification-folders/${parent.id}`)).body.folder.folder_name, 'December 14 leads');
  } finally {
    await t.close();
  }
});

test('parent folders: delete a parent with nested folders and finished jobs; jobs and results stay, nothing else is touched', async () => {
  const t = await startApp();
  try {
    const parent = await t.folder('12.14.26');
    const child = await t.folder('sample', { parent: parent.id });
    await t.folder('notes', { parent: child.id });
    const jobP = await t.waitFor((await t.newJob({ dest: parent.id })).id, (j) => j.status === 'completed');
    const jobC = await t.waitFor((await t.newJob({ dest: child.id, n: 100 })).id, (j) => j.status === 'completed');
    // Unrelated data that must survive: another top-level folder with a job, and another owner's folder.
    const other = await t.folder('DIMX');
    const jobO = await t.waitFor((await t.newJob({ dest: other.id, n: 100 })).id, (j) => j.status === 'completed');
    const bobs = await t.folder('12.14.26', { owner: 'bob' });

    const doomed = t.bulk.db.all('SELECT id FROM verification_files WHERE job_id IN (?, ?)', jobP.id, jobC.id).map((f) => [f.id, t.stored(f.id)]);
    assert.equal(doomed.length, 5 + 4, 'two batches + 3 job files, one batch + 3 job files');
    const kept = t.bulk.db.all('SELECT id FROM verification_files WHERE job_id = ?', jobO.id).map((f) => [f.id, t.stored(f.id)]);

    const check = (await t.api.get(`/verification-folders/${parent.id}/delete-check`)).body;
    assert.deepEqual(
      [check.can_delete, check.subfolder_count, check.file_count, check.finished_job_count, check.jobs.length],
      [true, 4, 9, 2, 2], // sample, notes and two job folders
    );
    assert.ok(check.total_bytes > 0);

    const refused = await t.api.del(`/verification-folders/${parent.id}`);
    assert.equal(refused.body.error.code, 'folder_not_empty', 'never deletes contents without confirmation');
    assert.equal((await t.api.get(`/verification-folders/${child.id}`)).status, 200);

    const ok = await t.api.del(`/verification-folders/${parent.id}?recursive=true`);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual([ok.body.deleted_folders, ok.body.deleted_files, ok.body.jobs_kept, ok.body.storage_cleanup], [5, 9, 2, 'done']);

    // Gone for the owner: listing, detail, delete-check, rename, and as a parent or destination.
    const names = (await t.api.get('/verification-folders')).body.folders.map((f) => f.id);
    for (const id of [parent.id, child.id, jobP.job_folder.id, jobC.job_folder.id]) {
      assert.equal(names.includes(id), false);
      assert.equal((await t.api.get(`/verification-folders/${id}`)).status, 404);
    }
    assert.equal((await t.api.patch(`/verification-folders/${parent.id}`, { folder_name: 'Back' })).status, 404);
    assert.equal((await t.api.post('/verification-folders', { folder_name: 'x', parent_folder_id: parent.id })).status, 404);
    for (const [id, path] of doomed) {
      assert.equal((await t.api.raw(`/verification-files/${id}/download`)).status, 404);
      assert.equal(existsSync(path), false, 'stored bytes removed');
    }

    // The job records and their verification results are kept; they can no longer be retried.
    const j = (await t.api.get(`/bulk-verification/jobs/${jobP.id}`)).body.job;
    assert.equal(j.status, 'completed');
    assert.equal(j.counts.verified, 200);
    assert.equal(t.bulk.db.get('SELECT COUNT(*) n FROM bulk_verification_job_leads WHERE job_id = ?', jobP.id).n, 200);
    assert.deepEqual([j.destination_folder, j.job_folder, j.results_folder_deleted, j.files.length], [null, null, true, 0]);
    assert.ok(j.batches.every((b) => b.output_file === null && b.can_retry === false));
    const retry = await t.api.post(`/bulk-verification/jobs/${jobP.id}/batches/${j.batches[0].id}/retry`);
    assert.equal(retry.status, 409);
    assert.ok((await t.api.get('/bulk-verification/jobs')).body.jobs.some((x) => x.id === jobC.id), 'still listed in Bulk Jobs');

    // Unrelated folders, files and other owners are untouched.
    assert.equal((await t.api.get(`/verification-folders/${other.id}`)).status, 200);
    for (const [id, path] of kept) {
      assert.equal((await t.api.raw(`/verification-files/${id}/download`)).status, 200);
      assert.ok(existsSync(path));
    }
    assert.equal((await t.api.get(`/verification-folders/${bobs.id}`, { owner: 'bob' })).status, 200);

    // The name can be used again, and it can receive new jobs.
    const again = await t.folder('12.14.26');
    assert.notEqual(again.id, parent.id);
    const fresh = await t.waitFor((await t.newJob({ dest: again.id, n: 100 })).id, (x) => x.status === 'completed');
    assert.equal(fresh.destination_folder.id, again.id);
    assert.equal(t.bulk.db.get('PRAGMA foreign_key_check'), undefined, 'no dangling references');
  } finally {
    await t.close();
  }
});

test('parent folders: an empty parent and a parent of only plain folders are removed outright', async () => {
  const t = await startApp();
  try {
    const empty = await t.folder('12.14.26');
    const check = (await t.api.get(`/verification-folders/${empty.id}/delete-check`)).body;
    assert.deepEqual([check.can_delete, check.subfolder_count, check.file_count, check.jobs.length], [true, 0, 0, 0]);
    assert.equal((await t.api.del(`/verification-folders/${empty.id}`)).status, 200);
    assert.equal(t.bulk.db.get('SELECT COUNT(*) n FROM verification_folders WHERE id = ?', empty.id).n, 0, 'row removed, not hidden');

    const p = await t.folder('Parent');
    await t.folder('A', { parent: p.id });
    assert.equal((await t.api.del(`/verification-folders/${p.id}?recursive=true`)).body.deleted_folders, 2);
    assert.equal(t.bulk.db.get("SELECT COUNT(*) n FROM verification_folders WHERE folder_name IN ('Parent', 'A')").n, 0);
  } finally {
    await t.close();
  }
});

test('folders: other owners can neither inspect, rename nor delete a parent folder or its children', async () => {
  const t = await startApp();
  try {
    const f = await t.folder('Private');
    const c = await t.folder('Inner', { parent: f.id });
    for (const id of [f.id, c.id]) {
      assert.equal((await t.api.get(`/verification-folders/${id}/delete-check`, { owner: 'bob' })).status, 404);
      assert.equal((await t.api.del(`/verification-folders/${id}?recursive=true`, { owner: 'bob' })).status, 404);
      assert.equal((await t.api.patch(`/verification-folders/${id}`, { folder_name: 'Hijack' }, { owner: 'bob' })).status, 404);
    }
    assert.equal((await t.api.get(`/verification-folders/${f.id}`)).body.folder.folder_name, 'Private');
    assert.equal((await t.api.get(`/verification-folders/${f.id}`)).body.subfolders.length, 1);
  } finally {
    await t.close();
  }
});

// ------------------------------------------------------------------------------ files: rename

test('files: rename changes only the name; content, links and storage stay; downloads use the new name', async () => {
  const t = await startApp();
  try {
    const { job } = await completedJob(t);
    const batch = job.batches[0];
    const fileId = batch.output_file.id;
    const before = t.bulk.db.get('SELECT * FROM verification_files WHERE id = ?', fileId);
    const dlBefore = await t.api.raw(`/verification-files/${fileId}/download`);
    assert.match(dlBefore.headers.get('content-disposition'), /customer_leads_.*_batch_001_verified\.csv/);

    const r = await t.api.patch(`/verification-files/${fileId}`, { file_name: '  Q4   Results ' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.file.file_name, 'Q4 Results.csv', '.csv added');
    assert.equal(r.body.file.storage_key, undefined, 'storage keys are never exposed');

    const after = t.bulk.db.get('SELECT * FROM verification_files WHERE id = ?', fileId);
    for (const k of ['id', 'owner_id', 'folder_id', 'job_id', 'batch_id', 'kind', 'storage_key', 'size_bytes', 'row_count', 'sha256', 'created_at']) assert.equal(after[k], before[k], k);

    const dl = await t.api.raw(`/verification-files/${fileId}/download`);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /filename="Q4 Results\.csv"/);
    assert.equal(dl.text, dlBefore.text, 'same content');
    const viaBatch = await t.api.raw(`/bulk-verification/jobs/${job.id}/batches/${batch.id}/download`);
    assert.match(viaBatch.headers.get('content-disposition'), /filename="Q4 Results\.csv"/);
    const j = (await t.api.get(`/bulk-verification/jobs/${job.id}`)).body.job;
    assert.equal(j.batches[0].output_file.file_name, 'Q4 Results.csv');
    const listing = (await t.api.get(`/verification-folders/${job.job_folder.id}`)).body.files.map((f) => f.file_name);
    assert.ok(listing.includes('Q4 Results.csv'));
  } finally {
    await t.close();
  }
});

test('files: duplicate, reserved, invalid and other owners\' renames are rejected', async () => {
  const t = await startApp();
  try {
    const { job } = await completedJob(t);
    const [b1, b2] = job.batches.map((b) => b.output_file.id);
    assert.equal((await t.api.patch(`/verification-files/${b1}`, { file_name: 'Shared name' })).status, 200);
    const dup = await t.api.patch(`/verification-files/${b2}`, { file_name: 'shared NAME.csv' });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'file_exists');
    for (const name of ['all_results.csv', 'batch_007_verified.csv', 'verification_summary.csv']) {
      assert.equal((await t.api.patch(`/verification-files/${b2}`, { file_name: name })).status, 422, name);
    }
    for (const name of ['', '   ', '../../etc/passwd', 'a/b.csv', 'a\\b', 'x:y', '.csv', '.hidden', 'x'.repeat(121)]) {
      const r = await t.api.patch(`/verification-files/${b2}`, { file_name: name });
      assert.equal(r.status, 422, JSON.stringify(name));
      assert.equal(r.body.error.code, 'invalid_file_name');
    }
    assert.equal((await t.api.patch(`/verification-files/${b2}`, { file_name: 'mine.csv' }, { owner: 'bob' })).status, 404);
    assert.equal((await t.api.patch('/verification-files/..%2F..%2Fetc', { file_name: 'x.csv' })).status, 404);
    assert.equal(t.bulk.db.get('SELECT file_name FROM verification_files WHERE id = ?', b2).file_name, 'batch_002_verified.csv');
  } finally {
    await t.close();
  }
});

test('files: a renamed batch file keeps its name when a batch retry regenerates it', async () => {
  const engine = createFakeEngine();
  engine.state.failEmails.add('user3@example.com');
  const t = await startApp({ engine });
  try {
    const dest = await t.folder('Retry');
    const job = await t.newJob({ dest: dest.id, n: 100, batch: 100 });
    const first = await t.waitFor(job.id, (j) => j.status === 'completed_with_errors');
    const fileId = first.batches[0].output_file.id;
    assert.equal((await t.api.patch(`/verification-files/${fileId}`, { file_name: 'Renamed batch' })).status, 200);
    engine.state.failEmails.clear();
    await t.api.post(`/bulk-verification/jobs/${job.id}/batches/${first.batches[0].id}/retry`);
    const second = await t.waitFor(job.id, (j) => j.status === 'completed');
    assert.equal(second.batches[0].output_file.id, fileId);
    assert.equal(second.batches[0].output_file.file_name, 'Renamed batch.csv');
  } finally {
    await t.close();
  }
});

// ------------------------------------------------------------------------------ files: delete

test('files: delete removes exactly that file (record and stored bytes); other files and results stay', async () => {
  const t = await startApp();
  try {
    const { job } = await completedJob(t);
    const [b1, b2] = job.batches.map((b) => b.output_file.id);
    const path1 = t.stored(b1);
    const path2 = t.stored(b2);
    assert.ok(existsSync(path1) && existsSync(path2));

    const r = await t.api.del(`/verification-files/${b1}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.storage_cleanup, 'done');
    assert.equal(existsSync(path1), false, 'stored bytes removed');
    assert.equal(existsSync(path2), true, 'other files untouched');
    assert.equal((await t.api.raw(`/verification-files/${b1}/download`)).status, 404);
    assert.equal((await t.api.raw(`/verification-files/${b2}/download`)).status, 200);
    assert.equal((await t.api.del(`/verification-files/${b1}`)).status, 404, 'already gone');

    const j = (await t.api.get(`/bulk-verification/jobs/${job.id}`)).body.job;
    assert.equal(j.batches[0].output_file, null);
    assert.equal(j.batches[0].status, 'completed', 'verification results stay with the job');
    assert.equal(j.counts.verified, 200);
    assert.equal((await t.api.raw(`/bulk-verification/jobs/${job.id}/download`)).status, 200, 'all_results still available');
    const listing = (await t.api.get(`/verification-folders/${job.job_folder.id}`)).body.files.map((f) => f.id);
    assert.equal(listing.includes(b1), false);
    assert.equal(listing.length, 4); // batch 2, all_results, verified_only, summary
  } finally {
    await t.close();
  }
});

test('files: files of a running job cannot be deleted; other owners cannot delete', async () => {
  const engine = createFakeEngine();
  let creates = 0;
  engine.state.holdIf = () => ++creates >= 2; // batch 1 finishes, batch 2 keeps the job running
  const t = await startApp({ engine });
  try {
    const dest = await t.folder('Live');
    const job = await t.newJob({ dest: dest.id });
    const running = await t.waitFor(job.id, (j) => j.batches[0].output_file && j.status === 'processing');
    const fileId = running.batches[0].output_file.id;
    const r = await t.api.del(`/verification-files/${fileId}`);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'file_in_use');
    assert.equal((await t.api.del(`/verification-files/${fileId}`, { owner: 'bob' })).status, 404);
    assert.ok(existsSync(t.stored(fileId)));
    assert.equal((await t.api.raw(`/verification-files/${fileId}/download`)).status, 200);
    // Renaming is harmless while the job runs.
    assert.equal((await t.api.patch(`/verification-files/${fileId}`, { file_name: 'Early look' })).status, 200);
  } finally {
    await t.close();
  }
});

test('files: a storage failure is reported and logged; the record is still removed (never points at nothing)', async () => {
  const t = await startApp();
  try {
    const { job } = await completedJob(t);
    const fileId = job.batches[0].output_file.id;
    const original = t.bulk.storage.remove;
    t.bulk.storage.remove = async () => {
      throw new Error('EACCES: permission denied');
    };
    errors.length = 0;
    const r = await t.api.del(`/verification-files/${fileId}`);
    t.bulk.storage.remove = original;
    assert.equal(r.status, 200);
    assert.equal(r.body.storage_cleanup, 'partial');
    assert.ok(errors.some((e) => e.includes('storage_cleanup_failed')));
    assert.equal(t.bulk.db.get('SELECT COUNT(*) n FROM verification_files WHERE id = ?', fileId).n, 0);
  } finally {
    await t.close();
  }
});

// ------------------------------------------------------------------------------ helpers

test('helpers: file-name validation, generated names and storage keys outside the root', async () => {
  assert.equal(validateFileName(' Q4  Results '), 'Q4 Results.csv');
  assert.equal(validateFileName('report.CSV'), 'report.CSV');
  assert.ok(isGeneratedFileName('batch_001_verified.csv') && isGeneratedFileName('all_results.csv'));
  assert.equal(isGeneratedFileName('Q4 Results.csv'), false);
  const storage = createStorage(mkdtempSync(join(tmpdir(), 'bulk-store-')));
  for (const key of ['../outside.csv', 'jobs/../../x.csv', '/etc/passwd', 'a\\b']) {
    await assert.rejects(storage.remove(key), /Invalid storage key/, key);
  }
});
