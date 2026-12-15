import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFolderTree, filterFolderTree, batchDisplayStatus, isActiveJob, formatBytes, formatDuration, JOB_STATUS_META, BATCH_STATUS_META, batchProviderNote, REGISTRY_SYNC_META, jobLabel, folderLabel, validateJobName, validateFolderNameInput, normalizeFileNameInput, folderDeleteConfirmed } from './bulkJobs.js';

const folders = [
  { id: 'c', folder_name: 'Client B', parent_folder_id: 'a' },
  { id: 'a', folder_name: 'Clients', parent_folder_id: null },
  { id: 'b', folder_name: 'client A', parent_folder_id: 'a' },
  { id: 'n', folder_name: 'November Campaign', parent_folder_id: null },
  { id: 'j', folder_name: 'Job_20261120_001', parent_folder_id: 'n' },
];

test('folder tree: nested, sorted case-insensitively', () => {
  const tree = buildFolderTree(folders);
  assert.deepEqual(tree.map((f) => f.folder_name), ['Clients', 'November Campaign']);
  assert.deepEqual(tree[0].children.map((f) => f.folder_name), ['client A', 'Client B']);
  assert.equal(tree[1].children[0].id, 'j');
});

test('folder search keeps ancestors of matches', () => {
  const tree = filterFolderTree(folders, 'client b');
  assert.equal(tree.length, 1);
  assert.equal(tree[0].folder_name, 'Clients');
  assert.deepEqual(tree[0].children.map((f) => f.folder_name), ['Client B']);
  assert.equal(filterFolderTree(folders, 'zzz').length, 0);
});

test('batch display status reflects the job state', () => {
  assert.equal(batchDisplayStatus({ status: 'pending' }, 'paused'), 'paused');
  assert.equal(batchDisplayStatus({ status: 'pending' }, 'queued'), 'queued');
  assert.equal(batchDisplayStatus({ status: 'completed' }, 'paused'), 'completed');
});

test('every server status has display metadata', () => {
  for (const s of ['draft', 'queued', 'processing', 'pausing', 'paused', 'completed', 'completed_with_errors', 'failed', 'cancelling', 'cancelled']) {
    assert.ok(JOB_STATUS_META[s], s);
  }
  for (const s of ['pending', 'processing', 'saving', 'completed', 'failed', 'retrying', 'cancelled']) assert.ok(BATCH_STATUS_META[s], s);
  assert.equal(isActiveJob('processing'), true);
  assert.equal(isActiveJob('paused'), false);
});

test('formatting', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatDuration(65_000), '1m 5s');
  assert.equal(formatDuration(null), '—');
});

test('batchProviderNote says what Retry will do with the provider job', () => {
  assert.match(batchProviderNote({ submission_state: 'provider_failed', provider_job_ref: 'F1', status: 'failed' }), /submits the batch again/);
  assert.match(batchProviderNote({ submission_state: 'submitted', provider_job_ref: 'F1', status: 'failed' }), /re-attaches/);
  assert.match(batchProviderNote({ submission_state: 'submitting', provider_job_ref: null, status: 'failed' }), /not confirmed/);
  assert.equal(batchProviderNote({ submission_state: null, provider_job_ref: null, status: 'completed' }), null);
  for (const s of ['disabled', 'pending', 'partially_failed', 'completed', 'waiting', 'nothing_to_sync']) assert.ok(REGISTRY_SYNC_META[s]?.label, s);
});

test('jobLabel / folderLabel show the display name and fall back for older responses', () => {
  assert.equal(jobLabel({ display_name: 'Customer Leads – December 14', job_name: 'customer_leads_December_14_2026' }), 'Customer Leads – December 14');
  assert.equal(jobLabel({ job_name: 'customer_leads_December_14_2026' }), 'customer_leads_December_14_2026');
  assert.equal(folderLabel({ folder_name: 'Job_20261214_001', display_name: 'Customer Leads – December 14' }), 'Customer Leads – December 14');
  assert.equal(folderLabel({ folder_name: 'Clients' }), 'Clients');
});

test('validateJobName rejects empty and over-long names', () => {
  assert.equal(validateJobName('  Marketing Contacts  '), null);
  assert.match(validateJobName('   '), /Enter a name/);
  assert.match(validateJobName(''), /Enter a name/);
  assert.match(validateJobName('x'.repeat(121)), /at most 120/);
  assert.equal(validateJobName('x'.repeat(120)), null);
});

test('validateFolderNameInput mirrors the server rules', () => {
  assert.equal(validateFolderNameInput('  Key Accounts '), null);
  for (const bad of ['', '   ', 'a/b', '../etc', 'a\\b', '..', 'x'.repeat(81)]) assert.ok(validateFolderNameInput(bad), JSON.stringify(bad));
});

test('normalizeFileNameInput adds .csv and rejects invalid names', () => {
  assert.deepEqual(normalizeFileNameInput(' Q4  Results '), { name: 'Q4 Results.csv', error: null });
  assert.equal(normalizeFileNameInput('report.CSV').name, 'report.CSV');
  for (const bad of ['', '  ', 'a/b', 'x:y', '.hidden', 'x'.repeat(121)]) assert.ok(normalizeFileNameInput(bad).error, JSON.stringify(bad));
});

test('folder delete confirmation: only the exact folder name enables Delete', () => {
  assert.equal(folderDeleteConfirmed('sample', 'sample'), true, 'correct name');
  assert.equal(folderDeleteConfirmed('Email Verification – December 14, 2026', 'Email Verification – December 14, 2026'), true);
  assert.equal(folderDeleteConfirmed('', 'sample'), false, 'empty input');
  assert.equal(folderDeleteConfirmed('sampel', 'sample'), false, 'incorrect name');
  assert.equal(folderDeleteConfirmed('Sample', 'sample'), false, 'case mismatch');
  assert.equal(folderDeleteConfirmed('SAMPLE', 'sample'), false, 'case mismatch');
  assert.equal(folderDeleteConfirmed('samp', 'sample'), false, 'partial');
  assert.equal(folderDeleteConfirmed('sample ', 'sample'), false, 'trailing space is not trimmed');
  assert.equal(folderDeleteConfirmed(' sample', 'sample'), false, 'leading space is not trimmed');
  assert.equal(folderDeleteConfirmed('12.14.26', '12.14.26'), true);
  assert.equal(folderDeleteConfirmed('12-14-26', '12.14.26'), false);
  assert.equal(folderDeleteConfirmed('Email Verification - December 14, 2026', 'Email Verification – December 14, 2026'), false, 'hyphen is not an en dash');
  assert.equal(folderDeleteConfirmed('', ''), false, 'an empty name never confirms');
  assert.equal(folderDeleteConfirmed(undefined, 'sample'), false);
});
