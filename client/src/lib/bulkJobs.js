/**
 * Display helpers for Bulk Verification Jobs. Plain functions/data (no React) so they can be
 * unit-tested with `node --test`.
 */

export const JOB_STATUS_META = {
  draft: { label: 'Draft', badge: 'bg-slate-100 text-slate-700 ring-slate-500/20' },
  queued: { label: 'Queued', badge: 'bg-sky-50 text-sky-700 ring-sky-600/20' },
  processing: { label: 'Processing', badge: 'bg-indigo-50 text-indigo-700 ring-indigo-600/20', spinning: true },
  pausing: { label: 'Pausing…', badge: 'bg-amber-50 text-amber-800 ring-amber-600/25', spinning: true },
  paused: { label: 'Paused', badge: 'bg-amber-50 text-amber-800 ring-amber-600/25' },
  completed: { label: 'Completed', badge: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20' },
  completed_with_errors: { label: 'Completed with errors', badge: 'bg-orange-50 text-orange-700 ring-orange-600/20' },
  failed: { label: 'Failed', badge: 'bg-red-50 text-red-700 ring-red-600/20' },
  cancelling: { label: 'Cancelling…', badge: 'bg-slate-100 text-slate-700 ring-slate-500/20', spinning: true },
  cancelled: { label: 'Cancelled', badge: 'bg-slate-100 text-slate-600 ring-slate-500/20' },
};

export const BATCH_STATUS_META = {
  pending: { label: 'Pending', badge: 'bg-slate-100 text-slate-600 ring-slate-500/20' },
  queued: { label: 'Queued', badge: 'bg-sky-50 text-sky-700 ring-sky-600/20' },
  processing: { label: 'Processing', badge: 'bg-indigo-50 text-indigo-700 ring-indigo-600/20', spinning: true },
  saving: { label: 'Saving results', badge: 'bg-violet-50 text-violet-700 ring-violet-600/20', spinning: true },
  retrying: { label: 'Retrying', badge: 'bg-amber-50 text-amber-800 ring-amber-600/25', spinning: true },
  completed: { label: 'Completed', badge: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20' },
  failed: { label: 'Failed', badge: 'bg-red-50 text-red-700 ring-red-600/20' },
  cancelled: { label: 'Cancelled', badge: 'bg-slate-100 text-slate-500 ring-slate-500/20' },
  paused: { label: 'Paused', badge: 'bg-amber-50 text-amber-800 ring-amber-600/25' },
};

/** Registry synchronisation (separate from verification: a sync problem never changes the results). */
export const REGISTRY_SYNC_META = {
  disabled: { label: 'Registry off', tone: 'slate', hint: 'The email registry is not used for this job.' },
  unknown: { label: 'Unknown', tone: 'slate', hint: 'The synchronisation state is not available.' },
  waiting: { label: 'Waiting for results', tone: 'slate', hint: 'Results are sent to the registry as each batch is verified.' },
  nothing_to_sync: { label: 'Nothing to sync', tone: 'slate', hint: 'Every result came from the registry already.' },
  pending: { label: 'Sync pending', tone: 'sky', hint: 'Verified results are being saved to the registry (rate-limited). Verification itself is complete for these records.' },
  partially_failed: { label: 'Sync partially failed', tone: 'red', hint: 'Some results could not be saved to the registry. The verification results are safe; retry the sync once the registry is available.' },
  completed: { label: 'Synced', tone: 'emerald', hint: 'All verified results are saved in the registry.' },
};

/** What a batch's error_kind means, in plain words. */
export const ERROR_KIND_LABEL = {
  provider: 'Provider error',
  provider_monitoring: 'Provider unreachable',
  registry: 'Registry unavailable',
  network: 'Network error',
  storage: 'Storage error',
  database: 'Database error',
  queue: 'Task lost',
  verification: 'Verification error',
};

/**
 * Provider job state of a batch: whether its results are already paid for at the provider and what a
 * Retry will do (re-attach to the same provider job, or submit it again).
 */
export function batchProviderNote(batch) {
  if (batch.submission_state === 'provider_failed') return 'The provider stopped this job; Retry submits the batch again.';
  if (batch.submission_state === 'provider_lost') return 'The provider no longer knows this job; check its dashboard, then Retry submits again.';
  if (batch.submission_state === 'submitting' && !batch.provider_job_ref) return 'Upload not confirmed by the provider; check its dashboard before retrying.';
  if (batch.provider_job_ref && batch.status === 'failed') return 'Retry re-attaches to the existing provider job (no new charge).';
  return null;
}

/** Statuses in which the server is still working on the job (the job page keeps polling). */
export const ACTIVE_JOB_STATUSES = ['queued', 'processing', 'pausing', 'cancelling'];
export const isActiveJob = (status) => ACTIVE_JOB_STATUSES.includes(status);

export const ELIGIBILITY_META = {
  eligible: { label: 'Valid format', className: 'text-emerald-700' },
  duplicate: { label: 'Duplicate', className: 'text-amber-700' },
  empty: { label: 'Empty', className: 'text-slate-500' },
  invalid_format: { label: 'Invalid format', className: 'text-red-700' },
};

/** What the batch table shows for a batch, e.g. "Pending" becomes "Paused" while the job is paused. */
export function batchDisplayStatus(batch, jobStatus) {
  if (batch.status === 'pending' && jobStatus === 'paused') return 'paused';
  if (batch.status === 'pending' && jobStatus === 'queued') return 'queued';
  return batch.status;
}

/** Flat folder list (with parent ids) -> sorted tree [{ ...folder, children: [] }]. */
export function buildFolderTree(folders) {
  const byId = new Map(folders.map((f) => [f.id, { ...f, children: [] }]));
  const roots = [];
  for (const f of byId.values()) {
    const parent = f.parent_folder_id ? byId.get(f.parent_folder_id) : null;
    (parent ? parent.children : roots).push(f);
  }
  const sort = (list) => {
    list.sort((a, b) => a.folder_name.localeCompare(b.folder_name, undefined, { sensitivity: 'base' }));
    list.forEach((f) => sort(f.children));
    return list;
  };
  return sort(roots);
}

/** Folders matching a search, plus their ancestors so the tree stays navigable. */
export function filterFolderTree(folders, search) {
  const q = String(search || '').trim().toLowerCase();
  if (!q) return buildFolderTree(folders);
  const byId = new Map(folders.map((f) => [f.id, f]));
  const keep = new Set();
  for (const f of folders) {
    if (!f.folder_name.toLowerCase().includes(q)) continue;
    for (let cur = f; cur && !keep.has(cur.id); cur = cur.parent_folder_id ? byId.get(cur.parent_folder_id) : null) keep.add(cur.id);
  }
  return buildFolderTree(folders.filter((f) => keep.has(f.id)));
}

export function formatBytes(n) {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const pad3 = (n) => String(n).padStart(3, '0');

/** Read a File as text (UTF-8). */
export function readFileText(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(new Error('The file could not be read.'));
    r.readAsText(file);
  });
}

/** Job names shown to people: the display name (renamable), falling back for older API responses. */
export const MAX_JOB_NAME = 120;
export function jobLabel(job) {
  return job?.display_name || job?.job_name || 'Bulk verification job';
}

/** Folder names shown to people: a job folder shows its job's label, any other folder its own name. */
export function folderLabel(folder) {
  return folder?.display_name || folder?.folder_name || '';
}

/** Client-side check matching the server's rename rules; returns an error message or null. */
export function validateJobName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return 'Enter a name for this job.';
  if (name.length > MAX_JOB_NAME) return `Job names can be at most ${MAX_JOB_NAME} characters.`;
  return null;
}

const FORBIDDEN_NAME_CHARS = /[\u0000-\u001f\u007f\\/:*?"<>|]/;

/** Client-side check matching the server's folder-name rules; returns an error message or null. */
export function validateFolderNameInput(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return 'Enter a folder name.';
  if (name.length > 80) return 'Folder names can be at most 80 characters.';
  if (FORBIDDEN_NAME_CHARS.test(name) || name === '.' || name === '..') return 'Folder names cannot contain / \\ : * ? " < > | or control characters.';
  return null;
}

/** File rename input -> { name (".csv" added when missing), error }. Mirrors the server's rules. */
export function normalizeFileNameInput(raw) {
  let name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return { name, error: 'Enter a file name.' };
  if (FORBIDDEN_NAME_CHARS.test(name)) return { name, error: 'File names cannot contain / \\ : * ? " < > | or control characters.' };
  if (!/\.csv$/i.test(name)) name = `${name}.csv`;
  if (name.startsWith('.')) return { name, error: 'Enter a file name.' };
  if (name.length > 120) return { name, error: 'File names can be at most 120 characters.' };
  return { name, error: null };
}


/**
 * Delete-folder confirmation: the typed text must be exactly the folder name shown in the dialog.
 * No trimming, no case folding, no partial match; an empty name never confirms.
 */
export function folderDeleteConfirmed(typed, folderName) {
  return typeof typed === 'string' && typeof folderName === 'string' && folderName.length > 0 && typed === folderName;
}
