/**
 * Persistent store for Bulk Verification Jobs (jobs, batches, leads, folders, files, imports).
 *
 * Uses Node's built-in SQLite (node:sqlite, Node >= 22.13): no extra dependency, transactional,
 * and the state survives restarts. The database is the authoritative copy of every result; the
 * CSV files written to folders are exports of it.
 *
 * Schema changes are applied as numbered migrations recorded in schema_migrations.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const MIGRATIONS = [
  {
    id: 1,
    name: 'create_bulk_verification_tables',
    sql: `
      CREATE TABLE verification_folders (
        id               TEXT PRIMARY KEY,
        owner_id         TEXT NOT NULL,
        parent_folder_id TEXT REFERENCES verification_folders(id) ON DELETE RESTRICT,
        folder_name      TEXT NOT NULL,
        description      TEXT,
        is_job_folder    INTEGER NOT NULL DEFAULT 0,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL
      );
      -- Folder names are unique (case-insensitively) within their parent, per owner.
      CREATE UNIQUE INDEX ux_folders_owner_parent_name
        ON verification_folders (owner_id, IFNULL(parent_folder_id, ''), lower(folder_name));
      CREATE INDEX ix_folders_owner ON verification_folders (owner_id);

      CREATE TABLE bulk_verification_imports (
        id              TEXT PRIMARY KEY,
        owner_id        TEXT NOT NULL,
        source_filename TEXT NOT NULL,
        columns_json    TEXT NOT NULL,
        rows_json       TEXT NOT NULL,
        email_column    TEXT,
        headerless      INTEGER NOT NULL DEFAULT 0,
        total_rows      INTEGER NOT NULL,
        job_id          TEXT,
        created_at      TEXT NOT NULL,
        expires_at      TEXT NOT NULL
      );
      CREATE INDEX ix_imports_owner ON bulk_verification_imports (owner_id);

      CREATE TABLE bulk_verification_jobs (
        id                    TEXT PRIMARY KEY,
        owner_id              TEXT NOT NULL,
        organization_id       TEXT,
        import_id             TEXT UNIQUE,
        client_request_id     TEXT,
        job_name              TEXT NOT NULL,
        source_filename       TEXT NOT NULL,
        destination_folder_id TEXT NOT NULL REFERENCES verification_folders(id) ON DELETE RESTRICT,
        job_folder_id         TEXT REFERENCES verification_folders(id) ON DELETE RESTRICT,
        email_column          TEXT NOT NULL,
        columns_json          TEXT NOT NULL,
        total_imported        INTEGER NOT NULL,
        total_eligible        INTEGER NOT NULL,
        total_duplicates      INTEGER NOT NULL DEFAULT 0,
        total_empty           INTEGER NOT NULL DEFAULT 0,
        total_invalid_format  INTEGER NOT NULL DEFAULT 0,
        batch_size            INTEGER NOT NULL,
        total_batches         INTEGER NOT NULL,
        completed_batches     INTEGER NOT NULL DEFAULT 0,
        failed_batches        INTEGER NOT NULL DEFAULT 0,
        verified_count        INTEGER NOT NULL DEFAULT 0,
        failed_count          INTEGER NOT NULL DEFAULT 0,
        valid_count           INTEGER NOT NULL DEFAULT 0,
        invalid_count         INTEGER NOT NULL DEFAULT 0,
        disposable_count      INTEGER NOT NULL DEFAULT 0,
        catchall_count        INTEGER NOT NULL DEFAULT 0,
        unknown_count         INTEGER NOT NULL DEFAULT 0,
        reused_count          INTEGER NOT NULL DEFAULT 0,
        status                TEXT NOT NULL,
        progress_percentage   REAL NOT NULL DEFAULT 0,
        pause_requested       INTEGER NOT NULL DEFAULT 0,
        cancel_requested      INTEGER NOT NULL DEFAULT 0,
        retry_count           INTEGER NOT NULL DEFAULT 0,
        error_message         TEXT,
        configuration_json    TEXT NOT NULL,
        created_at            TEXT NOT NULL,
        started_at            TEXT,
        completed_at          TEXT,
        updated_at            TEXT NOT NULL
      );
      CREATE UNIQUE INDEX ux_jobs_owner_client_request
        ON bulk_verification_jobs (owner_id, client_request_id) WHERE client_request_id IS NOT NULL;
      CREATE INDEX ix_jobs_owner_created ON bulk_verification_jobs (owner_id, created_at);
      CREATE INDEX ix_jobs_status ON bulk_verification_jobs (status);

      CREATE TABLE bulk_verification_batches (
        id                TEXT PRIMARY KEY,
        job_id            TEXT NOT NULL REFERENCES bulk_verification_jobs(id) ON DELETE CASCADE,
        batch_number      INTEGER NOT NULL,
        total_emails      INTEGER NOT NULL,
        verified_count    INTEGER NOT NULL DEFAULT 0,
        failed_count      INTEGER NOT NULL DEFAULT 0,
        valid_count       INTEGER NOT NULL DEFAULT 0,
        invalid_count     INTEGER NOT NULL DEFAULT 0,
        disposable_count  INTEGER NOT NULL DEFAULT 0,
        catchall_count    INTEGER NOT NULL DEFAULT 0,
        unknown_count     INTEGER NOT NULL DEFAULT 0,
        reused_count      INTEGER NOT NULL DEFAULT 0,
        status            TEXT NOT NULL,
        retry_count       INTEGER NOT NULL DEFAULT 0,
        attempt_count     INTEGER NOT NULL DEFAULT 0,
        error_kind        TEXT,
        error_message     TEXT,
        provider          TEXT,
        engine_job_id     TEXT,
        provider_job_ref  TEXT,
        lease_owner       TEXT,
        output_file_id    TEXT,
        started_at        TEXT,
        completed_at      TEXT,
        duration_ms       INTEGER,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        UNIQUE (job_id, batch_number)
      );
      CREATE INDEX ix_batches_job_status ON bulk_verification_batches (job_id, status);

      CREATE TABLE bulk_verification_job_leads (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id              TEXT NOT NULL REFERENCES bulk_verification_jobs(id) ON DELETE CASCADE,
        batch_id            TEXT REFERENCES bulk_verification_batches(id) ON DELETE CASCADE,
        original_row_number INTEGER NOT NULL,
        email               TEXT NOT NULL,
        normalized_email    TEXT NOT NULL,
        original_data_json  TEXT NOT NULL,
        eligibility         TEXT NOT NULL,          -- eligible | duplicate | empty | invalid_format
        duplicate_of_row    INTEGER,
        processing_status   TEXT NOT NULL,          -- pending | completed | failed | skipped
        verification_status TEXT,                   -- valid | invalid | disposable | catchall | unknown
        verification_result_json TEXT,
        verified_at         TEXT,
        error_message       TEXT,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL,
        UNIQUE (job_id, original_row_number)
      );
      -- One eligible lead per normalized email per job: duplicates are never verified twice.
      CREATE UNIQUE INDEX ux_leads_job_email_eligible
        ON bulk_verification_job_leads (job_id, normalized_email) WHERE eligibility = 'eligible';
      CREATE INDEX ix_leads_batch_status ON bulk_verification_job_leads (batch_id, processing_status);

      CREATE TABLE verification_files (
        id           TEXT PRIMARY KEY,
        owner_id     TEXT NOT NULL,
        folder_id    TEXT NOT NULL REFERENCES verification_folders(id) ON DELETE RESTRICT,
        job_id       TEXT REFERENCES bulk_verification_jobs(id) ON DELETE CASCADE,
        batch_id     TEXT REFERENCES bulk_verification_batches(id) ON DELETE CASCADE,
        kind         TEXT NOT NULL,                 -- batch | summary | all_results | verified_only
        file_name    TEXT NOT NULL,
        storage_key  TEXT NOT NULL UNIQUE,          -- private, relative to the storage root
        size_bytes   INTEGER NOT NULL,
        row_count    INTEGER,
        sha256       TEXT NOT NULL,
        mime_type    TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
      -- Export idempotency: one file per (job, batch, kind). Re-exports replace it in place.
      CREATE UNIQUE INDEX ux_files_job_batch_kind ON verification_files (job_id, IFNULL(batch_id, ''), kind);
      CREATE INDEX ix_files_folder ON verification_files (folder_id);
    `,
  },
  {
    // Independent concurrent jobs: expiring batch leases (safe claiming across workers/processes),
    // a persisted provider-submission state (no blind re-submission after an ambiguous upload),
    // and provider-reported credit usage per batch / job. Additive only: no existing data changes.
    id: 2,
    name: 'concurrent_jobs_leases_submission_credits',
    sql: `
      ALTER TABLE bulk_verification_batches ADD COLUMN lease_expires_at TEXT;
      ALTER TABLE bulk_verification_batches ADD COLUMN submission_state TEXT;   -- NULL | submitting | submitted
      ALTER TABLE bulk_verification_batches ADD COLUMN submitted_at TEXT;
      ALTER TABLE bulk_verification_batches ADD COLUMN credits_used INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE bulk_verification_jobs ADD COLUMN credits_used INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX ix_batches_status_lease ON bulk_verification_batches (status, lease_expires_at);
    `,
  },
  {
    // Durable registry synchronisation: one row per verification result that must reach the Email
    // Registry API. Tracked independently of provider verification (a registry outage never makes a
    // verification run again). Additive only: no existing table or row changes.
    id: 3,
    name: 'registry_sync_queue',
    sql: `
      CREATE TABLE registry_sync_queue (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        normalized_email   TEXT NOT NULL,
        payload_json       TEXT NOT NULL,
        status             TEXT NOT NULL,          -- pending | synced | failed (dead letter; manual retry)
        attempts           INTEGER NOT NULL DEFAULT 0,
        next_attempt_at    TEXT,
        last_error_code    TEXT,
        last_http_status   INTEGER,
        last_error         TEXT,
        job_id             TEXT,                   -- bulk job / batch the result belongs to (NULL: single or legacy bulk)
        batch_id           TEXT,
        source             TEXT,
        registry_record_id TEXT,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL,
        synced_at          TEXT
      );
      -- Duplicate detection: at most one unsent row per email per job.
      CREATE UNIQUE INDEX ux_registry_sync_pending ON registry_sync_queue (normalized_email, IFNULL(job_id, '')) WHERE status = 'pending';
      CREATE INDEX ix_registry_sync_job_status ON registry_sync_queue (job_id, status);
      CREATE INDEX ix_registry_sync_status ON registry_sync_queue (status, next_attempt_at);
    `,
  },
  {
    // User-facing job label (renamable). Additive and nullable: existing rows are NOT rewritten;
    // a NULL display_name is derived on read from the uploaded file name (bulk/naming.js).
    // job_name, the job id and the Job_YYYYMMDD_NNN folder name stay the internal identifiers.
    id: 4,
    name: 'bulk_job_display_name',
    sql: `ALTER TABLE bulk_verification_jobs ADD COLUMN display_name TEXT;`,
  },
  {
    // Deleting a folder tree that a finished bulk job used (its destination or results folder).
    // Job records keep pointing at those folders (NOT NULL / ON DELETE RESTRICT), so such folders are
    // marked deleted and hidden instead of removed; their files are still deleted. Additive: no
    // existing row changes. The unique-name index is rebuilt to ignore deleted folders, so a new
    // folder may reuse the name of a deleted one (same columns; only the WHERE clause is added).
    id: 5,
    name: 'folder_soft_delete',
    sql: `
      ALTER TABLE verification_folders ADD COLUMN deleted_at TEXT;
      DROP INDEX IF EXISTS ux_folders_owner_parent_name;
      CREATE UNIQUE INDEX ux_folders_owner_parent_name
        ON verification_folders (owner_id, IFNULL(parent_folder_id, ''), lower(folder_name)) WHERE deleted_at IS NULL;
    `,
  },
  {
    // API access tokens (auth.js). Additive: a new table and new indexes only; no existing row changes.
    // Ownership already exists on every bulk table (owner_id NOT NULL); rows created before access
    // control belong to the single-user owner "local", so a token created for owner "local" sees exactly
    // those rows. Only the SHA-256 of a token's secret is stored; the token itself is shown once.
    id: 6,
    name: 'api_access_tokens',
    sql: `
      CREATE TABLE IF NOT EXISTS api_tokens (
        id            TEXT PRIMARY KEY,
        owner_id      TEXT NOT NULL,
        label         TEXT,
        scope         TEXT NOT NULL CHECK (scope IN ('read', 'write', 'admin')),
        secret_sha256 TEXT NOT NULL,
        created_at    TEXT NOT NULL,
        expires_at    TEXT,
        revoked_at    TEXT,
        last_used_at  TEXT
      );
      CREATE INDEX IF NOT EXISTS ix_api_tokens_owner ON api_tokens (owner_id);
      CREATE INDEX IF NOT EXISTS ix_files_owner_job ON verification_files (owner_id, job_id);
    `,
  },
];

/**
 * options.busyTimeoutMs: how long a write waits for another connection's lock before SQLITE_BUSY.
 * options.logger: integrity-check result on open.
 */
export function openBulkDatabase(file, { busyTimeoutMs = 10_000, logger = console } = {}) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))};`);
  let integrity = 'not checked';
  if (file !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    // Cheap structural check (the database is small); a damaged file is reported loudly at startup
    // instead of failing later in the middle of a batch. Restore from a backup if this is not "ok".
    try {
      integrity = db.prepare('PRAGMA quick_check').all().map((r) => Object.values(r)[0]).join('; ');
    } catch (err) {
      integrity = `failed: ${err.message}`;
    }
    if (integrity !== 'ok') logger.error?.(`[bulk] ${JSON.stringify({ event: 'db_integrity_problem', file, result: integrity.slice(0, 500) })}`);
  }
  migrate(db);
  const wrapped = wrap(db);
  wrapped.file = file;
  wrapped.integrity = integrity;
  return wrapped;
}

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  const applied = new Set(db.prepare('SELECT id FROM schema_migrations').all().map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)').run(m.id, m.name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

/** Small helper layer: cached prepared statements + transactions. */
function wrap(db) {
  const cache = new Map();
  const stmt = (sql) => {
    let s = cache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };
  let depth = 0;
  return {
    raw: db,
    get: (sql, ...p) => stmt(sql).get(...p),
    all: (sql, ...p) => stmt(sql).all(...p),
    run: (sql, ...p) => stmt(sql).run(...p),
    /**
     * Run fn inside one short write transaction (nested calls join the outer one). fn must be
     * synchronous: node:sqlite is synchronous, so a transaction can never stay open across an
     * external request. BEGIN IMMEDIATE takes the write lock up front (waits up to busy_timeout), so
     * a transaction never fails half-way with SQLITE_BUSY on its first write.
     */
    tx(fn) {
      if (depth > 0) return fn();
      db.exec('BEGIN IMMEDIATE'); // throws SQLITE_BUSY after busy_timeout: nothing was started
      depth += 1;
      try {
        const r = fn();
        depth -= 1;
        db.exec('COMMIT');
        return r;
      } catch (err) {
        depth -= 1;
        try {
          if (db.isTransaction !== false) db.exec('ROLLBACK');
        } catch {
          /* SQLite may already have rolled back (e.g. SQLITE_FULL); the original error matters */
        }
        throw err;
      }
    },
    migrations: () => db.prepare('SELECT id, name, applied_at FROM schema_migrations ORDER BY id').all(),
    /** Size of the database and its WAL (diagnostics). */
    sizes() {
      const page = db.prepare('PRAGMA page_size').get().page_size;
      const pages = db.prepare('PRAGMA page_count').get().page_count;
      const free = db.prepare('PRAGMA freelist_count').get().freelist_count;
      return { bytes: page * pages, freeBytes: page * free };
    },
    close: () => db.close(),
  };
}
