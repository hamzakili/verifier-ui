/**
 * Bulk Verification Jobs module: wires the database, folders, exporter, job service, background
 * runner and HTTP routes together on top of the app's existing verification engine (`central`).
 */
import { openBulkDatabase } from './db.js';
import { createFolderService } from './folders.js';
import { createExporter, createStorage } from './exporter.js';
import { createJobService } from './jobs.js';
import { createBulkRunner } from './runner.js';
import { createBulkRouter } from './routes.js';
import { createRegistryJournal } from './registryJournal.js';

/**
 * This app has no user accounts: it is a single-user tool. Every bulk job, folder and file is
 * still stored with an owner id and every query is scoped to it, so per-user (or per-org)
 * isolation only needs a different resolveOwner — e.g. one that reads the authenticated user
 * from a session or token — without touching the rest of the module.
 */
export const SINGLE_USER_OWNER = 'local';
const defaultResolveOwner = () => SINGLE_USER_OWNER;

export function createBulkModule({ config, central: realCentral, service, providers, limiter, requestedMode, options = {}, logger = options.logger || console }) {
  // options.engine: tests substitute a controllable engine with the same interface as `central`.
  const central = options.engine || realCentral;
  const db = openBulkDatabase(options.dbFile ?? config.bulk.dbFile, { busyTimeoutMs: config.bulk.dbBusyTimeoutMs, logger });
  const storage = createStorage(options.storageDir ?? config.bulk.storageDir);
  const folders = createFolderService(db);
  const exporter = createExporter({ db, storage });

  // Registry synchronisation becomes durable: the real engine's save queue journals into this
  // database and reloads whatever a previous run left unsent.
  const journal = createRegistryJournal(db);
  const registryOn = Boolean(realCentral?.enabled);
  if (registryOn) realCentral.attachJournal?.(journal);

  const jobs = createJobService({
    db,
    folders,
    providers,
    resolveMode: (mode, provider) => service.resolve(mode, provider).mode,
    registryEnabled: Boolean(central.enabled),
    registrySync: {
      jobStats: (jobId) => journal.jobStats(jobId),
      retry: registryOn ? (jobId) => realCentral.retryRegistrySync({ jobId }) : null,
    },
    logger,
  });
  const runner = createBulkRunner({
    db,
    jobs,
    central,
    providers,
    exporter,
    options: {
      pollMs: config.bulk.pollMs,
      maxConcurrentJobs: config.bulk.maxConcurrentJobs,
      batchConcurrency: config.bulk.batchConcurrency,
      leaseMs: config.bulk.leaseMs,
      sweepMs: config.bulk.sweepMs,
      monitorMaxMs: config.providerMonitor?.maxMs,
      monitorMaxBackoffMs: config.providerMonitor?.maxBackoffMs,
      ...(options.runner || {}),
    },
    logger,
  });
  jobs.attachRunner(runner);
  const router = createBulkRouter({ jobs, folders, storage, db, resolveOwner: options.resolveOwner || defaultResolveOwner, limiter, requestedMode, logger });

  return {
    db,
    storage,
    folders,
    jobs,
    runner,
    router,
    journal,
    /** Operational state for GET /api/diagnostics (no owner data, no credentials). */
    diagnostics() {
      const byStatus = Object.fromEntries(db.all('SELECT status, COUNT(*) n FROM bulk_verification_jobs GROUP BY status').map((r) => [r.status, r.n]));
      const failedBatches24h = db.get("SELECT COUNT(*) n FROM bulk_verification_batches WHERE status = 'failed' AND updated_at >= ?", new Date(Date.now() - 86_400_000).toISOString()).n;
      return {
        runner: runner.stats(),
        jobs: byStatus,
        failedBatchesLast24h: failedBatches24h,
        registrySync: journal.stats(),
        database: { file: db.file === ':memory:' ? ':memory:' : db.file, integrity: db.integrity, ...db.sizes(), migrations: db.migrations().map((m) => m.id) },
        storageDir: storage.root,
      };
    },
    async close() {
      await runner.stop();
      db.close();
    },
  };
}
