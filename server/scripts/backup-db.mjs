#!/usr/bin/env node
/**
 * Online, consistent backup of the bulk-verification SQLite database (safe while verifier-api runs).
 *
 *   node --disable-warning=ExperimentalWarning scripts/backup-db.mjs [source.sqlite] [backup-dir]
 *
 * Source: argument, else BULK_DB_FILE from server/.env, else server/data/bulk-verification.sqlite.
 * Uses `VACUUM INTO`, which writes a single self-contained file (WAL content included) from one read
 * transaction, so it never blocks the running server for long and never modifies the source.
 * The copy is checked with PRAGMA quick_check and its row counts are reported next to the source's.
 * Existing files are never overwritten. Exit code 0 = verified backup written.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(serverDir, '.env') }); // read only; never written

const resolveFrom = (p) => (path.isAbsolute(p) ? p : path.resolve(serverDir, p));
const source = resolveFrom(process.argv[2] || process.env.BULK_DB_FILE || 'data/bulk-verification.sqlite');
const outDir = resolveFrom(process.argv[3] || 'data/backups');

if (!fs.existsSync(source)) {
  console.error(`Source database not found: ${source}`);
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const target = path.join(outDir, `${path.basename(source, path.extname(source))}-${stamp}.sqlite`);
if (fs.existsSync(target)) {
  console.error(`Refusing to overwrite ${target}`);
  process.exit(1);
}

const TABLES = ['verification_folders', 'bulk_verification_imports', 'bulk_verification_jobs', 'bulk_verification_batches', 'bulk_verification_job_leads', 'verification_files', 'registry_sync_queue', 'schema_migrations'];
const counts = (db) => {
  const have = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  return Object.fromEntries(TABLES.filter((t) => have.has(t)).map((t) => [t, db.prepare(`SELECT COUNT(*) n FROM "${t}"`).get().n]));
};

const src = new DatabaseSync(source);
src.exec('PRAGMA busy_timeout = 30000');
let before;
try {
  before = counts(src);
  src.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`); // must run outside a transaction
} finally {
  src.close();
}

const copy = new DatabaseSync(target, { readOnly: true });
const integrity = Object.values(copy.prepare('PRAGMA quick_check').get())[0];
const after = counts(copy);
copy.close();

// Rows can be added between the count and the copy while the server runs, so counts are reported,
// and only a missing table or a backup with FEWER rows than counted just before fails the check.
const missing = Object.keys(before).filter((t) => !(t in after) || after[t] < before[t]);
const ok = integrity === 'ok' && missing.length === 0;
console.log(JSON.stringify({ ok, source, backup: target, bytes: fs.statSync(target).size, integrity, rows: after, rowsBeforeCopy: before, problems: missing }, null, 2));
process.exit(ok ? 0 : 2);
