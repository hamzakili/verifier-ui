/**
 * HTTP API for Bulk Verification Jobs and verification folders/files.
 *
 * Every route resolves the caller's owner id first (resolveOwner) and every lookup is scoped to
 * it, so one owner can never see, change or download another owner's jobs, folders or files.
 * Responses follow this app's conventions: { success: true, ... } and, for errors,
 * { success: false, error: { code, message, details? } } (rendered by the app's error handler).
 */
import express from 'express';
import { ApiError } from '../errors.js';
import { BATCH_SIZES, planBatches } from './importer.js';
import { VERIFIED_ONLY_FILE, buildCombinedVerifiedCsv, buildVerifiedOnlyCsv, isGeneratedFileName } from './exporter.js';
import { jobDisplayName } from './naming.js';

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// Every id in a bulk route is a server-generated UUID. Anything else (path tricks, enumeration
// attempts, typos) is answered like an unknown id, before any lookup.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createBulkRouter({ jobs, folders, storage, db, resolveOwner, limiters = {}, requestedMode, logger = console }) {
  const r = express.Router();
  const pass = (req, res, next) => next();
  const download = limiters.download || pass;
  for (const [param, code, message] of [
    ['id', 'not_found', 'Not found.'],
    ['batchId', 'batch_not_found', 'Batch not found.'],
    ['importId', 'import_not_found', 'Import not found.'],
  ]) {
    r.param(param, (req, res, next, value) => (UUID.test(value) ? next() : next(new ApiError(404, code, message))));
  }

  r.use((req, res, next) => {
    const owner = resolveOwner(req);
    if (!owner) return next(new ApiError(401, 'unauthenticated', 'Sign in to use bulk verification.'));
    req.ownerId = String(owner);
    next();
  });
  // Rate limits per owner: every request, then changes, then downloads (per route below).
  if (limiters.all) r.use(limiters.all);
  if (limiters.write) r.use((req, res, next) => (['GET', 'HEAD'].includes(req.method) ? next() : limiters.write(req, res, next)));

  /** Remove stored bytes after the records are gone. Failures are logged, not hidden: 'done' | 'partial'. */
  async function removeStored(keys) {
    let failed = 0;
    for (const key of keys) {
      try {
        await storage.remove(key);
      } catch (err) {
        failed += 1;
        logger.error?.(`[bulk] ${JSON.stringify({ event: 'storage_cleanup_failed', storage_key: key, error: err.message })}`);
      }
    }
    return failed ? 'partial' : 'done';
  }

  async function sendFile(res, file, downloadName) {
    if (!(await storage.exists(file.storage_key))) {
      throw new ApiError(410, 'file_missing', 'The file is no longer available in storage. Retry the batch to regenerate it.');
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(downloadName));
    res.setHeader('Content-Length', String(file.size_bytes));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    await new Promise((resolve, reject) => {
      const s = storage.stream(file.storage_key);
      s.on('error', reject);
      res.on('finish', resolve);
      res.on('close', resolve);
      s.pipe(res);
    });
  }
  /** A CSV built on request (never stored), with the same headers as stored downloads. */
  function sendCsv(res, buffer, downloadName, rowCount) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(downloadName));
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Row-Count', String(rowCount));
    res.end(buffer);
  }
  const jobFileName = (jobId, ownerId, fileName) => {
    if (!isGeneratedFileName(fileName)) return fileName; // renamed by its owner: download under that exact name
    const job = jobs.requireJob(ownerId, jobId);
    const base = job.job_name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);
    return `${base}_${fileName}`;
  };

  // ------------------------------------------------------------ folders & files

  // Verified-only CSV combining every bulk job whose results are in this folder or below it.
  r.get('/verification-folders/:id/download/verified-only', download, (req, res) => {
    const { folder, jobs: list } = folders.verifiedExportJobs(req.ownerId, req.params.id);
    if (!list.length) throw new ApiError(404, 'no_verification_jobs', 'This folder does not contain results of any bulk verification job.');
    const { buffer, rowCount } = buildCombinedVerifiedCsv(db, list, jobDisplayName);
    const base = folder.folder_name.replace(/[^\p{L}\p{N}._ -]+/gu, '_').trim().slice(0, 80) || 'folder';
    sendCsv(res, buffer, `${base}_${VERIFIED_ONLY_FILE}`, rowCount);
  });

  r.get('/verification-folders', (req, res) => {
    const includeJobFolders = req.query.include_job_folders !== 'false';
    res.json({ success: true, folders: folders.list(req.ownerId, { includeJobFolders }) });
  });

  r.post('/verification-folders', (req, res) => {
    const folder = folders.create(req.ownerId, req.body || {});
    res.status(201).json({ success: true, message: 'Folder created.', folder });
  });

  r.get('/verification-folders/:id', (req, res) => {
    res.json({ success: true, ...folders.detail(req.ownerId, req.params.id) });
  });

  /** Rename a folder (same id; paths update everywhere). Job output folders: rename the job instead. */
  r.patch('/verification-folders/:id', (req, res) => {
    res.json({ success: true, message: 'Folder renamed.', folder: folders.rename(req.ownerId, req.params.id, req.body || {}) });
  });

  /** What deleting the folder would remove, and whether it is allowed (shown before confirming). */
  r.get('/verification-folders/:id/delete-check', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, ...folders.deleteCheck(req.ownerId, req.params.id) });
  });

  /**
   * Delete a folder. A folder with contents needs ?recursive=true (sent only after the user confirmed
   * what deleteCheck listed). Stored files are removed after the database commit; a failed removal
   * leaves an unreachable file behind (logged), never a record pointing at a missing file.
   */
  r.delete(
    '/verification-folders/:id',
    asyncRoute(async (req, res) => {
      const recursive = req.query.recursive === 'true' || req.body?.recursive === true;
      const { deleted_folders, deleted_files, jobs_kept, storage_keys } = folders.remove(req.ownerId, req.params.id, { recursive });
      const cleanup = await removeStored(storage_keys);
      res.json({ success: true, message: 'Folder deleted.', deleted_folders, deleted_files, jobs_kept, storage_cleanup: cleanup });
    }),
  );

  /** Rename a result file: only the name changes (the stored file, its job and batch links stay). */
  r.patch('/verification-files/:id', (req, res) => {
    res.json({ success: true, message: 'File renamed.', file: folders.renameFile(req.ownerId, req.params.id, req.body || {}) });
  });

  r.delete(
    '/verification-files/:id',
    asyncRoute(async (req, res) => {
      const { file, storage_key } = folders.removeFile(req.ownerId, req.params.id);
      const cleanup = await removeStored([storage_key]);
      res.json({ success: true, message: 'File deleted.', file: { id: file.id, file_name: file.file_name }, storage_cleanup: cleanup });
    }),
  );

  r.get(
    '/verification-files/:id/download',
    download,
    asyncRoute(async (req, res) => {
      const f = jobs.fileById(req.ownerId, req.params.id);
      await sendFile(res, f, f.job_id ? jobFileName(f.job_id, req.ownerId, f.file_name) : f.file_name);
    }),
  );

  // ------------------------------------------------------------ import

  r.post('/bulk-verification/import', (req, res) => {
    const b = req.body || {};
    const imp = jobs.createImport(req.ownerId, { filename: b.filename, content: b.content, email_column: b.email_column });
    res.status(201).json({ success: true, import: imp });
  });

  r.get('/bulk-verification/imports/:id', (req, res) => {
    res.json({ success: true, import: jobs.getImport(req.ownerId, req.params.id) });
  });

  r.put('/bulk-verification/imports/:id', (req, res) => {
    res.json({ success: true, import: jobs.setImportColumn(req.ownerId, req.params.id, req.body?.email_column) });
  });

  /** Batch calculation (also included in the import response as batch_plans). */
  r.get('/bulk-verification/plan', (req, res) => {
    const eligible = Number.parseInt(req.query.eligible, 10);
    const size = Number.parseInt(req.query.batch_size, 10);
    if (!Number.isInteger(eligible) || eligible < 0 || eligible > 10000) throw new ApiError(422, 'invalid_eligible', '"eligible" must be between 0 and 10,000.');
    if (!BATCH_SIZES.includes(size)) throw new ApiError(422, 'invalid_batch_size', `"batch_size" must be one of ${BATCH_SIZES.join(', ')}.`);
    res.json({ success: true, plan: planBatches(eligible, size) });
  });

  // ------------------------------------------------------------ jobs

  r.post('/bulk-verification/jobs', (req, res) => {
    const { job, created } = jobs.createJob(req.ownerId, req.body || {}, { requestedMode: requestedMode(req) });
    res.status(created ? 201 : 200).json({
      success: true,
      message: created ? 'Bulk verification job created.' : 'This job was already created.',
      duplicate: !created,
      job,
    });
  });

  r.get('/bulk-verification/jobs', (req, res) => {
    const pick = (k) => (typeof req.query[k] === 'string' ? req.query[k] : undefined);
    res.json({
      success: true,
      ...jobs.list(req.ownerId, {
        page: pick('page'), limit: pick('limit'), search: pick('search'), status: pick('status'),
        from: pick('from'), to: pick('to'), sort: pick('sort'), direction: pick('direction'),
      }),
    });
  });

  r.get('/bulk-verification/jobs/:id', (req, res) => {
    res.json({ success: true, job: jobs.detail(req.ownerId, req.params.id) });
  });

  /** Rename: only { display_name } is accepted; ids, job_name, folders and files never change. */
  r.patch('/bulk-verification/jobs/:id', (req, res) => {
    res.json({ success: true, message: 'Job renamed.', job: jobs.rename(req.ownerId, req.params.id, req.body) });
  });

  /** Polled by the job page while the job is active (this app has no websocket/SSE layer). */
  r.get('/bulk-verification/jobs/:id/progress', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, job: jobs.detail(req.ownerId, req.params.id) });
  });

  r.get('/bulk-verification/jobs/:id/batches/:batchId', (req, res) => {
    res.json({ success: true, ...jobs.batchDetail(req.ownerId, req.params.id, req.params.batchId, { page: req.query.page, limit: req.query.limit }) });
  });

  r.post('/bulk-verification/jobs/:id/start', (req, res) => res.json({ success: true, message: 'Job started.', job: jobs.start(req.ownerId, req.params.id) }));
  r.post('/bulk-verification/jobs/:id/pause', (req, res) => res.json({ success: true, message: 'Pause requested.', job: jobs.pause(req.ownerId, req.params.id) }));
  r.post('/bulk-verification/jobs/:id/resume', (req, res) => res.json({ success: true, message: 'Job resumed.', job: jobs.resume(req.ownerId, req.params.id) }));
  r.post(
    '/bulk-verification/jobs/:id/cancel',
    asyncRoute(async (req, res) => res.json({ success: true, message: 'Cancel requested.', job: await jobs.cancel(req.ownerId, req.params.id) })),
  );
  r.post('/bulk-verification/jobs/:id/batches/:batchId/retry', (req, res) => {
    res.json({ success: true, message: 'Batch queued for retry.', job: jobs.retryBatch(req.ownerId, req.params.id, req.params.batchId) });
  });
  /** Re-send this job's registry saves that were given up on (verification is not repeated). */
  r.post('/bulk-verification/jobs/:id/registry-sync/retry', (req, res) => {
    const { requeued, job } = jobs.retryRegistrySync(req.ownerId, req.params.id);
    res.json({
      success: true,
      message: requeued ? `${requeued} record(s) queued for registry synchronisation again.` : 'There were no failed registry records to retry.',
      requeued,
      job,
    });
  });

  r.get(
    '/bulk-verification/jobs/:id/batches/:batchId/download',
    download,
    asyncRoute(async (req, res) => {
      const f = jobs.batchFile(req.ownerId, req.params.id, req.params.batchId);
      await sendFile(res, f, jobFileName(req.params.id, req.ownerId, f.file_name));
    }),
  );

  // Verified-only CSV of one job (deliverable records only, all batches).
  r.get(
    '/bulk-verification/jobs/:id/download/verified-only',
    download,
    asyncRoute(async (req, res) => {
      const { job, file } = jobs.verifiedOnly(req.ownerId, req.params.id);
      if (file && (await storage.exists(file.storage_key))) {
        if (file.row_count != null) res.setHeader('X-Row-Count', String(file.row_count));
        await sendFile(res, file, jobFileName(job.id, req.ownerId, file.file_name));
        return;
      }
      const { buffer, rowCount } = buildVerifiedOnlyCsv(db, job);
      sendCsv(res, buffer, jobFileName(job.id, req.ownerId, VERIFIED_ONLY_FILE), rowCount);
    }),
  );

  r.get(
    '/bulk-verification/jobs/:id/download',
    download,
    asyncRoute(async (req, res) => {
      const f = jobs.jobFile(req.ownerId, req.params.id);
      await sendFile(res, f, jobFileName(req.params.id, req.ownerId, f.file_name));
    }),
  );

  return r;
}
