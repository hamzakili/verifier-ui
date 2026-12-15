/**
 * Logical folders for verification output ("My Verification Files"). Folders exist only in the
 * database; files are stored under a private storage root and are never addressed by path.
 * Every operation is scoped to the owner, and a folder that is not the caller's is reported as
 * "not found" so other owners' folders cannot even be probed.
 */
import { randomUUID } from 'node:crypto';
import { ApiError } from '../errors.js';
import { jobDisplayName } from './naming.js';
import { isGeneratedFileName } from './exporter.js';

const MAX_DEPTH = 8;
const INVALID_CHARS = /[\u0000-\u001f\u007f\\/:*?"<>|]/;
const MAX_FILE_NAME = 120;
// Jobs that may still write to their folder / files: their files cannot be deleted meanwhile.
const ACTIVE_JOB_STATUSES = ['queued', 'processing', 'pausing', 'cancelling'];
// Jobs that are over and cannot continue by themselves. Folders they used may be deleted (their job
// records and verification results stay). Any other job (draft, queued, running, paused, failed and
// resumable) protects every folder it uses: deleting them would pull its results out from under it.
export const FINISHED_JOB_STATUSES = ['completed', 'completed_with_errors', 'cancelled'];

export function validateFolderName(raw) {
  const name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!name) throw new ApiError(422, 'invalid_folder_name', 'Enter a folder name.', { folder_name: ['Enter a folder name.'] });
  if (name.length > 80) throw new ApiError(422, 'invalid_folder_name', 'Folder names can be at most 80 characters.', { folder_name: ['At most 80 characters.'] });
  if (INVALID_CHARS.test(name) || name === '.' || name === '..') {
    throw new ApiError(422, 'invalid_folder_name', 'Folder names cannot contain / \\ : * ? " < > | or control characters.', {
      folder_name: ['Contains characters that are not allowed.'],
    });
  }
  return name;
}

/**
 * Display name of a result file. Only the name changes on rename (never the stored file or its key);
 * ".csv" is added when missing so the download still opens in a spreadsheet.
 */
export function validateFileName(raw) {
  let name = String(raw ?? '').replace(/\s+/g, ' ').trim();
  const invalid = (message) => new ApiError(422, 'invalid_file_name', message, { file_name: [message] });
  if (!name) throw invalid('Enter a file name.');
  if (INVALID_CHARS.test(name)) throw invalid('File names cannot contain / \\ : * ? " < > | or control characters.');
  if (!/\.csv$/i.test(name)) name = `${name}.csv`;
  if (/^\.+csv$/i.test(name) || name.startsWith('.')) throw invalid('Enter a file name.');
  if (name.length > MAX_FILE_NAME) throw invalid(`File names can be at most ${MAX_FILE_NAME} characters.`);
  return name;
}

export function createFolderService(db) {
  const now = () => new Date().toISOString();

  function find(ownerId, id) {
    if (typeof id !== 'string' || !id) return null;
    // Deleted folders (kept only because a finished job's record points at them) do not exist for anyone.
    return db.get('SELECT * FROM verification_folders WHERE id = ? AND owner_id = ? AND deleted_at IS NULL', id, ownerId) || null;
  }

  function requireOwned(ownerId, id, { message = 'Folder not found.', code = 'folder_not_found' } = {}) {
    const f = find(ownerId, id);
    if (!f) throw new ApiError(404, code, message);
    return f;
  }

  /** "My Verification Files / Clients / Client A" */
  function pathOf(ownerId, folder) {
    const parts = [folder.folder_name];
    let cur = folder;
    for (let i = 0; i < MAX_DEPTH + 2 && cur.parent_folder_id; i++) {
      cur = find(ownerId, cur.parent_folder_id);
      if (!cur) break;
      parts.unshift(cur.folder_name);
    }
    return ['My Verification Files', ...parts].join(' / ');
  }

  function depthOf(ownerId, folderId) {
    let d = 0;
    let cur = find(ownerId, folderId);
    while (cur?.parent_folder_id && d <= MAX_DEPTH) {
      d += 1;
      cur = find(ownerId, cur.parent_folder_id);
    }
    return d;
  }

  /** The job that writes to a job folder (owner-scoped), for its user-facing label. */
  function jobOf(ownerId, f) {
    if (!f.is_job_folder) return null;
    return db.get(
      'SELECT id, job_name, display_name, source_filename, created_at, status FROM bulk_verification_jobs WHERE job_folder_id = ? AND owner_id = ?',
      f.id,
      ownerId,
    ) || null;
  }

  function view(ownerId, f) {
    const job = jobOf(ownerId, f);
    const counts = db.get(
      `SELECT (SELECT COUNT(*) FROM verification_folders c WHERE c.parent_folder_id = ? AND c.deleted_at IS NULL) AS subfolders,
              (SELECT COUNT(*) FROM verification_files v WHERE v.folder_id = ?) AS files`,
      f.id,
      f.id,
    );
    return {
      id: f.id,
      folder_name: f.folder_name, // internal identity of a job folder (Job_YYYYMMDD_NNN); never renamed
      // User-facing label: the job's display name for job folders, otherwise the folder name.
      display_name: job ? jobDisplayName(job) : f.folder_name,
      job_id: job ? job.id : null,
      description: f.description,
      parent_folder_id: f.parent_folder_id,
      is_job_folder: Boolean(f.is_job_folder),
      path: pathOf(ownerId, f),
      subfolder_count: counts.subfolders,
      file_count: counts.files,
      created_at: f.created_at,
      updated_at: f.updated_at,
    };
  }

  /** A result file, owner-scoped: another owner's file is reported as not found. */
  function requireFile(ownerId, fileId) {
    const f = typeof fileId === 'string' ? db.get('SELECT * FROM verification_files WHERE id = ? AND owner_id = ?', fileId, ownerId) : null;
    if (!f) throw new ApiError(404, 'file_not_found', 'File not found.');
    return f;
  }

  /** Public file fields (never the storage key). */
  function fileRow(f) {
    return { id: f.id, kind: f.kind, file_name: f.file_name, size_bytes: f.size_bytes, row_count: f.row_count, mime_type: f.mime_type, job_id: f.job_id, batch_id: f.batch_id, folder_id: f.folder_id, created_at: f.created_at, updated_at: f.updated_at };
  }

  /** The folder and everything below it (owner-scoped), and the bulk jobs that use any of those folders. */
  function inspectTree(ownerId, root) {
    const ids = [root.id];
    for (let i = 0; i < ids.length && ids.length < 10_000; i++) {
      for (const c of db.all('SELECT id FROM verification_folders WHERE owner_id = ? AND parent_folder_id = ? AND deleted_at IS NULL', ownerId, ids[i])) ids.push(c.id);
    }
    const marks = ids.map(() => '?').join(',');
    const files = db.get(`SELECT COUNT(*) n, IFNULL(SUM(size_bytes), 0) bytes FROM verification_files WHERE owner_id = ? AND folder_id IN (${marks})`, ownerId, ...ids);
    const jobs = db
      .all(
        `SELECT id, job_name, display_name, source_filename, created_at, status, destination_folder_id FROM bulk_verification_jobs
          WHERE owner_id = ? AND (destination_folder_id IN (${marks}) OR job_folder_id IN (${marks})) ORDER BY created_at`,
        ownerId, ...ids, ...ids,
      )
      .map((j) => ({
        id: j.id,
        display_name: jobDisplayName(j),
        status: j.status,
        role: ids.includes(j.destination_folder_id) ? 'destination' : 'results',
        finished: FINISHED_JOB_STATUSES.includes(j.status),
      }));
    const blocking = jobs.filter((j) => !j.finished);
    let reason = null;
    if (blocking.length) {
      const names = blocking.slice(0, 3).map((j) => `“${j.display_name}”`).join(', ') + (blocking.length > 3 ? ` and ${blocking.length - 3} more` : '');
      const which = blocking.length === 1 ? 'the bulk job' : `${blocking.length} bulk jobs:`;
      reason = root.is_job_folder && blocking.every((j) => j.role === 'results')
        ? `This folder holds the results of ${which} ${names}, which has not finished (it is running, paused, failed or not started). Wait until it completes, or cancel it, before deleting the folder.`
        : `This folder (or a folder inside it) is used by ${which} ${names}, which has not finished (running, paused, failed or not started). Wait until it completes, or cancel it, before deleting the folder.`;
    }
    return {
      ids,
      subfolder_count: ids.length - 1,
      file_count: files.n,
      total_bytes: files.bytes,
      jobs,
      finished_job_count: jobs.length - blocking.length,
      can_delete: blocking.length === 0,
      reason,
    };
  }

  function verifiedExportJobs(ownerId, root) {
    const { ids } = inspectTree(ownerId, root);
    return db.all(
      `SELECT * FROM bulk_verification_jobs WHERE owner_id = ? AND job_folder_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at, id`,
      ownerId,
      ...ids,
    );
  }

  function insert(ownerId, { name, description = null, parentId = null, isJobFolder = false }) {
    const id = randomUUID();
    const t = now();
    try {
      db.run(
        `INSERT INTO verification_folders (id, owner_id, parent_folder_id, folder_name, description, is_job_folder, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id, ownerId, parentId, name, description, isJobFolder ? 1 : 0, t, t,
      );
    } catch (err) {
      if (/UNIQUE/i.test(err.message)) {
        throw new ApiError(409, 'folder_exists', `A folder named "${name}" already exists here.`, { folder_name: ['A folder with this name already exists here.'] });
      }
      throw err;
    }
    return find(ownerId, id);
  }

  return {
    find,
    requireOwned,
    pathOf,
    view: (ownerId, f) => view(ownerId, f),

    /** All of the owner's folders (flat; the UI builds the tree from parent_folder_id). */
    list(ownerId, { includeJobFolders = true } = {}) {
      const rows = db.all(
        `SELECT * FROM verification_folders WHERE owner_id = ? AND deleted_at IS NULL ${includeJobFolders ? '' : 'AND is_job_folder = 0'} ORDER BY lower(folder_name)`,
        ownerId,
      );
      return rows.map((f) => view(ownerId, f));
    },

    create(ownerId, { folder_name, description, parent_folder_id }) {
      const name = validateFolderName(folder_name);
      const desc = description == null || description === '' ? null : String(description).trim().slice(0, 500) || null;
      let parentId = null;
      if (parent_folder_id) {
        parentId = requireOwned(ownerId, parent_folder_id, { message: 'The parent folder was not found.', code: 'parent_folder_not_found' }).id;
        if (depthOf(ownerId, parentId) >= MAX_DEPTH - 1) throw new ApiError(422, 'folder_too_deep', `Folders can be nested at most ${MAX_DEPTH} levels deep.`);
      }
      return view(ownerId, insert(ownerId, { name, description: desc, parentId }));
    },

    /** Folder with its subfolders, files and breadcrumb trail. */
    detail(ownerId, id) {
      const f = requireOwned(ownerId, id);
      const children = db.all('SELECT * FROM verification_folders WHERE owner_id = ? AND parent_folder_id = ? AND deleted_at IS NULL ORDER BY lower(folder_name)', ownerId, f.id);
      const files = db.all(
        `SELECT id, kind, file_name, size_bytes, row_count, mime_type, job_id, batch_id, created_at, updated_at
           FROM verification_files WHERE owner_id = ? AND folder_id = ? ORDER BY file_name`,
        ownerId,
        f.id,
      );
      const breadcrumb = [];
      let cur = f;
      for (let i = 0; cur && i < MAX_DEPTH + 2; i++) {
        const j = jobOf(ownerId, cur);
        breadcrumb.unshift({ id: cur.id, folder_name: cur.folder_name, display_name: j ? jobDisplayName(j) : cur.folder_name });
        cur = cur.parent_folder_id ? find(ownerId, cur.parent_folder_id) : null;
      }
      const j = jobOf(ownerId, f);
      const job = j ? { id: j.id, job_name: j.job_name, display_name: jobDisplayName(j), status: j.status } : null;
      // Bulk jobs whose results are in this folder or below it (for the combined verified-only download).
      const results_job_count = verifiedExportJobs(ownerId, f).length;
      return { folder: view(ownerId, f), subfolders: children.map((c) => view(ownerId, c)), files, breadcrumb, job, verified_only: { job_count: results_job_count } };
    },

    /**
     * The jobs whose verified records a folder's verified-only download combines: every bulk job whose
     * results folder is this folder or inside it (owner-scoped; deleted folders excluded), oldest first.
     */
    verifiedExportJobs(ownerId, id) {
      const f = requireOwned(ownerId, id);
      return { folder: f, jobs: verifiedExportJobs(ownerId, f) };
    },

    /**
     * Rename (and optionally re-describe) a folder. The id, parent, files and every job reference stay
     * the same; paths are computed from names, so they update everywhere at once. A job's output folder
     * keeps its technical name: its label is the job's display name (rename the job instead).
     */
    rename(ownerId, id, body = {}) {
      const f = requireOwned(ownerId, id);
      if (f.is_job_folder) {
        throw new ApiError(409, 'job_folder_rename_not_allowed', 'This folder belongs to a bulk verification job. Rename the job instead.');
      }
      const name = validateFolderName(body.folder_name);
      const desc = 'description' in body ? (body.description == null || body.description === '' ? null : String(body.description).trim().slice(0, 500) || null) : f.description;
      try {
        db.run('UPDATE verification_folders SET folder_name = ?, description = ?, updated_at = ? WHERE id = ? AND owner_id = ?', name, desc, now(), f.id, ownerId);
      } catch (err) {
        if (/UNIQUE/i.test(err.message)) {
          throw new ApiError(409, 'folder_exists', `A folder named "${name}" already exists here.`, { folder_name: ['A folder with this name already exists here.'] });
        }
        throw err;
      }
      return view(ownerId, find(ownerId, f.id));
    },

    /**
     * What deleting this folder would remove, and whether it is allowed. Used by the UI to explain the
     * consequences before anything is deleted, and re-checked inside the delete transaction.
     */
    deleteCheck(ownerId, id) {
      const f = requireOwned(ownerId, id);
      const { ids, ...check } = inspectTree(ownerId, f); // folder ids stay internal
      return { folder: view(ownerId, f), ...check };
    },

    /**
     * Delete a folder (any level, including a top-level parent) and, with confirmation, its contents.
     * - Empty folders are deleted directly. A folder with subfolders or files is deleted only with
     *   { recursive: true } (the UI shows deleteCheck and asks first); without it nothing is touched.
     * - A tree used by a bulk job that has not finished is never deleted (409 folder_in_use).
     * - Finished jobs that used the tree keep their job record and verification results; their result
     *   files are deleted with the folder. Their folders are marked deleted (hidden everywhere) rather
     *   than removed, because the job record must keep pointing at a folder row.
     * Only this owner's rows under this folder are touched. Returns the storage keys of deleted files
     * for the caller to remove after the commit.
     */
    remove(ownerId, id, { recursive = false } = {}) {
      return db.tx(() => {
        const f = requireOwned(ownerId, id);
        const t = inspectTree(ownerId, f);
        if (!t.can_delete) throw new ApiError(409, 'folder_in_use', t.reason, { jobs: t.jobs.filter((j) => !j.finished) });
        if ((t.subfolder_count > 0 || t.file_count > 0) && !recursive) {
          throw new ApiError(409, 'folder_not_empty', 'This folder still contains files or subfolders. Confirm to delete it together with its contents.', {
            subfolder_count: t.subfolder_count,
            file_count: t.file_count,
          });
        }
        const files = t.ids.length ? db.all(`SELECT id, storage_key FROM verification_files WHERE owner_id = ? AND folder_id IN (${t.ids.map(() => '?').join(',')})`, ownerId, ...t.ids) : [];
        for (const file of files) {
          db.run('UPDATE bulk_verification_batches SET output_file_id = NULL WHERE output_file_id = ?', file.id);
          db.run('DELETE FROM verification_files WHERE id = ? AND owner_id = ?', file.id, ownerId);
        }
        if (t.jobs.length) {
          // Finished jobs point at folders in this tree: hide the whole tree (a hidden child keeps its
          // parent row valid). Every lookup ignores deleted folders, so the tree is gone for the owner.
          const stamp = now();
          for (const folderId of t.ids) db.run('UPDATE verification_folders SET deleted_at = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL', stamp, stamp, folderId, ownerId);
        } else {
          // Deepest folders first (parent_folder_id is ON DELETE RESTRICT).
          for (const folderId of [...t.ids].reverse()) db.run('DELETE FROM verification_folders WHERE id = ? AND owner_id = ?', folderId, ownerId);
        }
        return { deleted_folders: t.ids.length, deleted_files: files.length, jobs_kept: t.jobs.length, storage_keys: files.map((x) => x.storage_key) };
      });
    },

    /**
     * Rename a result file: only file_name (what the owner sees and downloads as) changes. The stored
     * file, its storage key, folder, job and batch links, size, checksum and dates are kept.
     */
    renameFile(ownerId, fileId, body = {}) {
      const f = requireFile(ownerId, fileId);
      const name = validateFileName(body.file_name);
      if (name !== f.file_name && isGeneratedFileName(name)) {
        throw new ApiError(422, 'invalid_file_name', 'This name is reserved for files the app creates. Choose another name.', { file_name: ['Reserved name.'] });
      }
      const clash = db.get(
        'SELECT id FROM verification_files WHERE owner_id = ? AND folder_id = ? AND lower(file_name) = lower(?) AND id != ?',
        ownerId, f.folder_id, name, f.id,
      );
      if (clash) throw new ApiError(409, 'file_exists', `A file named "${name}" already exists in this folder.`, { file_name: ['A file with this name already exists here.'] });
      db.run('UPDATE verification_files SET file_name = ?, updated_at = ? WHERE id = ? AND owner_id = ?', name, now(), f.id, ownerId);
      return fileRow(requireFile(ownerId, f.id));
    },

    /**
     * Delete a result file (database record now; the stored bytes are removed by the caller after the
     * commit). Refused while its job can still write to it. The job's verification results stay in
     * the job; only this file is gone (a batch retry would export it again).
     */
    removeFile(ownerId, fileId) {
      return db.tx(() => {
        const f = requireFile(ownerId, fileId);
        const job = f.job_id ? db.get('SELECT id, status FROM bulk_verification_jobs WHERE id = ? AND owner_id = ?', f.job_id, ownerId) : null;
        if (job && ACTIVE_JOB_STATUSES.includes(job.status)) {
          throw new ApiError(409, 'file_in_use', 'This file belongs to a bulk job that is still running. Wait until it finishes, or pause it, before deleting the file.');
        }
        db.run('UPDATE bulk_verification_batches SET output_file_id = NULL WHERE output_file_id = ?', f.id);
        db.run('DELETE FROM verification_files WHERE id = ? AND owner_id = ?', f.id, ownerId);
        return { file: fileRow(f), storage_key: f.storage_key };
      });
    },

    /** Create the per-job output folder inside the destination, e.g. "Job_20261120_001". Never reuses an existing folder. */
    createJobFolder(ownerId, parentId, date = new Date()) {
      const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
      const existing = db
        .all(`SELECT folder_name FROM verification_folders WHERE owner_id = ? AND parent_folder_id = ? AND folder_name LIKE ?`, ownerId, parentId, `Job_${stamp}_%`)
        .map((r) => Number.parseInt(r.folder_name.slice(`Job_${stamp}_`.length), 10))
        .filter(Number.isFinite);
      let seq = existing.length ? Math.max(...existing) + 1 : 1;
      for (let attempt = 0; attempt < 50; attempt++, seq++) {
        try {
          return insert(ownerId, { name: `Job_${stamp}_${String(seq).padStart(3, '0')}`, parentId, isJobFolder: true });
        } catch (err) {
          if (err.code !== 'folder_exists') throw err;
        }
      }
      throw new ApiError(500, 'folder_create_failed', 'Could not create a unique job folder.');
    },
  };
}
