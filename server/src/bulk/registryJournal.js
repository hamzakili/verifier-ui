/**
 * Durable record of registry synchronisation (table registry_sync_queue, migration 3), used by the
 * registry save queue (services/registrySaveQueue.js). Every verification result that must reach the
 * Email Registry API gets a row BEFORE the request is made; the row moves to 'synced' once the
 * registry confirms it, or to 'failed' (dead letter) when it is given up, and stays there until a
 * manual retry. 'pending' rows are reloaded after a restart, so nothing is lost by a crash.
 *
 * The registry POST is an upsert by email, so re-sending a row (e.g. after a crash between the
 * request and the 'synced' update) never creates a duplicate registry record.
 */
const SYNCED_RETENTION_DAYS = 14;

export function createRegistryJournal(db) {
  const now = () => new Date().toISOString();
  const errText = (err) => String(err?.message || err?.code || 'error').slice(0, 300);

  return {
    /** [{ payload, meta: { jobId, batchId, source } }] -> row ids (same order), one transaction. */
    addMany(list) {
      const t = now();
      return db.tx(() =>
        list.map(({ payload, meta = {} }) => {
          const jobId = meta.jobId ?? null;
          const existing = db.get(
            "SELECT id FROM registry_sync_queue WHERE normalized_email = ? AND IFNULL(job_id, '') = ? AND status = 'pending'",
            payload.email, jobId ?? '',
          );
          if (existing) {
            db.run(
              'UPDATE registry_sync_queue SET payload_json = ?, batch_id = COALESCE(?, batch_id), updated_at = ? WHERE id = ?',
              JSON.stringify(payload), meta.batchId ?? null, t, existing.id,
            );
            return existing.id;
          }
          const r = db.run(
            `INSERT INTO registry_sync_queue (normalized_email, payload_json, status, attempts, job_id, batch_id, source, created_at, updated_at)
             VALUES (?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
            payload.email, JSON.stringify(payload), jobId, meta.batchId ?? null, meta.source ?? payload.metadata?.origin ?? null, t, t,
          );
          return Number(r.lastInsertRowid);
        }),
      );
    },

    synced(id, recordId) {
      if (id == null) return;
      const t = now();
      db.run(
        "UPDATE registry_sync_queue SET status = 'synced', attempts = attempts + 1, synced_at = ?, updated_at = ?, registry_record_id = ?, next_attempt_at = NULL, last_error = NULL WHERE id = ?",
        t, t, recordId == null ? null : String(recordId), id,
      );
    },

    retrying(id, { attempts, nextAt, err }) {
      if (id == null) return;
      db.run(
        'UPDATE registry_sync_queue SET attempts = ?, next_attempt_at = ?, last_error_code = ?, last_http_status = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = \'pending\'',
        attempts, nextAt, err?.code ?? null, err?.httpStatus ?? err?.status ?? null, errText(err), now(), id,
      );
    },

    failed(id, { attempts, err }) {
      if (id == null) return;
      db.run(
        "UPDATE registry_sync_queue SET status = 'failed', attempts = ?, next_attempt_at = NULL, last_error_code = ?, last_http_status = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
        attempts, err?.code ?? null, err?.httpStatus ?? err?.status ?? null, errText(err), now(), id,
      );
    },

    /** Rows to (re)load into the in-memory queue on start. */
    pendingRows: () => db.all("SELECT * FROM registry_sync_queue WHERE status = 'pending' ORDER BY id"),

    /**
     * Manual retry: failed rows (of one job, or all) go back to pending with a fresh attempt budget.
     * A failed row whose email already has a pending row for the same job is simply dropped from the
     * dead letter (the pending one will deliver a result for that email).
     */
    requeueFailed({ jobId } = {}) {
      const t = now();
      return db.tx(() => {
        const rows = jobId
          ? db.all("SELECT * FROM registry_sync_queue WHERE status = 'failed' AND job_id = ?", jobId)
          : db.all("SELECT * FROM registry_sync_queue WHERE status = 'failed'");
        const out = [];
        for (const r of rows) {
          const dup = db.get(
            "SELECT id FROM registry_sync_queue WHERE normalized_email = ? AND IFNULL(job_id, '') = ? AND status = 'pending'",
            r.normalized_email, r.job_id ?? '',
          );
          if (dup) {
            db.run("UPDATE registry_sync_queue SET status = 'synced', last_error = 'superseded by a newer pending save', updated_at = ? WHERE id = ?", t, r.id);
            continue;
          }
          db.run("UPDATE registry_sync_queue SET status = 'pending', attempts = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ?", t, r.id);
          out.push({ ...r, status: 'pending', attempts: 0, next_attempt_at: null });
        }
        return out;
      });
    },

    /** Unsent result for this email (lets a new job reuse it instead of paying again after a restart). */
    findPending(email) {
      const r = db.get("SELECT payload_json FROM registry_sync_queue WHERE normalized_email = ? AND status IN ('pending','failed') ORDER BY id DESC LIMIT 1", email);
      if (!r) return null;
      try {
        return JSON.parse(r.payload_json);
      } catch {
        return null;
      }
    },

    /** Per-job synchronisation state for the job page. */
    jobStats(jobId) {
      const s = db.get(
        `SELECT SUM(status = 'pending') pending, SUM(status = 'synced') synced, SUM(status = 'failed') failed, COUNT(*) total,
                MAX(CASE WHEN status = 'synced' THEN synced_at END) last_synced_at
           FROM registry_sync_queue WHERE job_id = ?`,
        jobId,
      );
      const last = db.get(
        "SELECT last_error_code code, last_http_status http_status, last_error message, updated_at at FROM registry_sync_queue WHERE job_id = ? AND status IN ('pending','failed') AND last_error IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
        jobId,
      );
      return { pending: s.pending || 0, synced: s.synced || 0, failed: s.failed || 0, total: s.total || 0, lastSyncedAt: s.last_synced_at || null, lastError: last || null };
    },

    /** Backlog for diagnostics. */
    stats() {
      const s = db.get(
        "SELECT SUM(status = 'pending') pending, SUM(status = 'failed') failed, SUM(status = 'synced') synced, MIN(CASE WHEN status = 'pending' THEN created_at END) oldest_pending FROM registry_sync_queue",
      );
      return { pending: s.pending || 0, failed: s.failed || 0, synced: s.synced || 0, oldestPendingAt: s.oldest_pending || null };
    },

    /**
     * Keep the table small: confirmed rows of single checks / legacy bulk runs (no job) are dropped
     * after the retention period. Rows of bulk jobs are kept (bounded by the job's leads, at most 10,000) so the
     * job page can always show its synchronisation state.
     */
    purgeSynced(days = SYNCED_RETENTION_DAYS) {
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      return db.run("DELETE FROM registry_sync_queue WHERE status = 'synced' AND job_id IS NULL AND synced_at < ?", cutoff).changes;
    },
  };
}
