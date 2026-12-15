# Bulk Verification — Reliability Audit & Remediation

Scope: `server/` (Express API, bulk job runner, provider adapters, registry client, SQLite store) and the
Bulk Verification Jobs UI in `client/`. Audited on the development checkout (Windows), **not** on the
production VPS: items that can only be checked on the server (systemd unit, real `.env`, disk, running
instances) are listed in §8 as a checklist with the exact commands to run.

Baseline before any change (working tree already contained uncommitted concurrency work — 13 modified
files, `providers/rateLimiter.js` and `test/bulk.concurrency.test.js` new):

```
npm test   ->  tests 105 · pass 99 · fail 0 · cancelled 2 · skipped 4
cancelled: bulk.concurrency.test.js "I: the provider limiter queues ..." (+ "J: credit integrity", cancelled by its parent)
```

---

## 1. How the pipeline actually works (verified in code)

```
POST /bulk-verification/jobs ─► SQLite: job + batches + leads (one transaction)
runner.pump()  (≤ BULK_MAX_CONCURRENT_JOBS jobs in this process)
  └ worker(job): claimNext() = UPDATE … RETURNING inside BEGIN IMMEDIATE, with lease_owner + lease_expires_at
      └ processBatch: heartbeat renews the lease
          verifyLeads:
            provider_job_ref set? ─yes─► central.resumeBulkJob   (re-attach, never re-upload)
                                   └no─► submission_state='submitting' → central.createBulkJob
                                          (registry lookup → provider upload → onSubmitted persists ref)
            poll central.bulkStatus (in-memory central job, which polls the provider every 3 s)
            central.bulkResults → persistResults(): leads + credits + clear ref in ONE transaction
          export batch CSV (atomic write + read-back SHA-256) → batch 'completed'
  settle(): pause / cancel / finalizeJob (all_results.csv + summary) once no lease is live
Registry saves: central.persist() → registrySaveQueue (in memory, token bucket) → POST /email-verifications
```

What is already sound and was kept: atomic lease-based batch claiming, persisted provider job reference
before anything else can fail, "unconfirmed upload is never re-sent automatically", results + credits +
reference cleared in one transaction, atomic verified exports, idempotent job creation
(`import_id` UNIQUE, `client_request_id` unique per owner), owner scoping on every query, all SQLite
transactions synchronous (node:sqlite is synchronous, so **no transaction can span an external request** —
verified for every `db.tx` call).

---

## 2. Confirmed defects

| # | Severity | Where | Defect | Reproduction |
|---|---|---|---|---|
| D1 | **High** | `services/registrySaveQueue.js` (whole module), `central.js persist()` | Registry synchronisation is **not durable**. Results waiting to be saved live only in process memory: a restart/crash drops them; after 8 failed attempts a record is dropped with only a log line. Nothing records that a job's results never reached the registry, and later jobs pay the provider again for those emails. | Registry returns 429/5xx for > ~8 min, or `systemctl restart verifier-api` while saves are queued → records never appear in the registry; no UI or DB trace. |
| D2 | **High** | `emailRegistryService.request()` + `registrySaveQueue.run()` | **429 amplification.** Each save is retried 3× inside the client (the production log `POST /email-verifications 429 attempt: 3`), then re-queued per item, while the token bucket keeps sending *other* items at full rate. No global back-off, `Retry-After` ignored by the queue and capped at 10 s in the client. | 300 new results with Laravel `API_RATE_LIMIT=120` → bursts of 429s, each item burning its attempts. |
| D3 | **High** | `central.js tick()` (`MAX_TICK_ERRORS = 10`), `runner.js verifyLeads()` (`maxPollErrors = 5`), `classifyError()` | **Monitoring errors fail the job although the provider job is fine.** 10 consecutive `fileinfo` errors (~3.5 min) mark the in-memory job *failed*, with the error code discarded. The runner re-attaches (correctly: no re-upload) but counts it as one of 3 attempts → after ≈10–12 min of `monitor_pending` the batch and job are `failed` while MillionVerifier keeps processing and billing the file. With the registry disabled the runner polls the provider directly and gives up after 5 errors (~90 s). | Make `fileinfo` answer `{"error":"monitor_pending"}` for 15 min → job `failed`, "Batch N failed. The verification provider returned an error: MillionVerifier is temporarily unavailable (monitor_pending)". |
| D4 | Medium-High | `providers/millionverifier.js millionVerifierError()` | `monitor_pending` falls through to the generic `provider_unavailable` branch; the message tells the user to "switch to NeverBounce manually" — doing that for an already-submitted file means **paying twice**. | Any `{"error":"monitor_pending"}` body. |
| D5 | Medium | `runner.js TRANSIENT_CODES`, `jobs.js clearUnconfirmedSubmission()` | A **terminal provider failure** (MV file `canceled`/`error`) is retried by re-attaching to the dead file, and the batch reference is never cleared, so every manual retry re-attaches to the same dead file — the batch can never be completed. MV `file_not_found` maps to `job_not_found`, which the runner treats as "lost in-memory job" (transient) → same loop. | Cancel the file in the MV dashboard while the batch runs → 3 automatic attempts, then every Retry fails identically. |
| D6 | Medium | `central.js resumeBulkJob()` | Re-attaching to an already-paid provider job first requires a registry lookup; with `EMAIL_REGISTRY_FALLBACK=block` a registry outage makes re-attachment fail and consumes batch attempts, although the provider already holds the results. | Restart during a registry outage with a batch in flight → batch `failed` (registry_unavailable). |
| D7 | Medium | `runner.js pump()` | A job loop that throws (e.g. SQLite `SQLITE_FULL` while marking a batch failed) is only logged; the job stays `processing` with nobody working on it until the next restart. No periodic sweep re-queues orphaned active jobs. | Disk full during `failBatch` → job stuck "Processing" indefinitely. |
| D8 | Medium | `runner.js processBatchLeased()/failBatch()` | Cancel during a retry back-off (or after a batch failure) calls `finalizeCancel()` directly, even when other workers of the same job (`BULK_BATCH_CONCURRENCY>1`) hold live leases: their batches are flipped to `cancelled` mid-flight and their completion is then rejected by the lease check, although their results were persisted. Latent with the default of 1. | `BULK_BATCH_CONCURRENCY=3`, make one batch fail transiently, cancel during its back-off. |
| D9 | Low-Medium | `runner.js wait()` | Pause is not honoured during retry back-off/outage waits (only cancel wakes the wait), so "Pausing…" can last for the whole retry budget. | Registry outage + Pause. |
| D10 | Low | `providers/rateLimiter.js pump()` | The per-second wait timer is `unref()`'d: when nothing else keeps the event loop alive, queued provider calls never start (the 2 cancelled tests). Harmless under Express (the listening socket keeps the loop alive). | `node --test` test I. |
| D11 | Low | providers (`millionverifier.js`, `neverbounce.js`) | Provider `Retry-After` is ignored; fixed back-off without jitter (`[10 s, 30 s, 90 s]`), so concurrent jobs retry in lock-step. | Three jobs hitting a 429 at once retry at the same instants. |
| D12 | Low | `src/index.js` shutdown | The registry save queue is not stopped/drained on SIGTERM (follows from D1). | `systemctl restart` with saves queued. |
| D13 | Low | `providers/millionverifier.js createJob()` | An upload answered with HTTP 200 but no `file_id` is reported as an ordinary error, so the batch is re-uploaded automatically although MV may have created the file. | Malformed 200 response to `upload`. |
| D14 | Low | `config.js` | `BULK_MAX_CONCURRENT_JOBS` has no upper bound; the working copy default is 5 while `.env.example` documents 1. | `BULK_MAX_CONCURRENT_JOBS=500` is accepted. |
| D15 | Medium (UX/integrity) | `client/src/pages/BulkJobDetail.jsx`, `BulkContext.jsx` | The UI cannot distinguish "provider temporarily unavailable" from normal processing, shows nothing about registry synchronisation, and the legacy Bulk CSV Verifier shows "Bulk job failed" after D3 although the provider file is still running and billing. | Any D1/D3 scenario. |
| D16 | **High** (integrity) | `runner.js finalizeJob()` | *Found while testing the fixes.* After the user retried **one** failed batch while another batch of the job was still failed, the retried batch's completion finalised the job as completed although the other batch's leads were never verified, which breaks "never mark incomplete jobs completed". | Job with 2 batches, both fail → Retry batch 1 only → job shows completed, batch 2 leads still `pending`. |
| D17 | Low | `services/registrySaveQueue.js` | The queue's back-off timer was `unref()`'d (same pattern as D10): with nothing else holding the event loop, queued registry saves never ran. Masked under Express. | Found by the new registry tests (they hung). |

## 3. Risks (not defects; no evidence of failure in code or logs)

| # | Area | Risk | Recommendation |
|---|---|---|---|
| R1 | Security | **No authentication** on any API route (single owner `local`). If `verifier.saasdev.tech` is not protected at the proxy (basic auth / IP allow-list), anyone can start paid jobs and read the registry. | Verify the nginx config (§8). Ownership is already scoped by `resolveOwner`, so real auth only needs a different resolver. |
| R2 | Provider capacity | 3 concurrent jobs × 1 batch each = 3 MV files in flight. MV plan limits are not published in code. | Separate submission/monitoring limiters (implemented, conservative defaults); raise only after watching `/api/diagnostics`. |
| R3 | Multi-process | Two processes on one database: batches are protected by leases; registry sync rows could be sent by both (harmless — the registry POST is an upsert by email). | Run one service instance (systemd already does). |
| R4 | Legacy flow | `/api/verify/bulk` jobs are in-memory by design: lost on restart (the page reports "Lost track of bulk job"). | Use Bulk Verification Jobs for anything that matters. |
| R5 | Limits | Imports are capped at **10,000 leads** (`MAX_LEADS`, raised from 1,000 in production commit `7d9a813` and merged into this release); larger files are rejected with `too_many_leads`. | Tests assert 10,000 is accepted and 10,001 rejected. |
| R6 | SQLite | WAL + `busy_timeout=5000` were already set; SQLite errors were unclassified (all treated as permanent "verification" failures). | Configurable busy timeout, classification, startup `quick_check`, online backups (`VACUUM INTO`). |
| R7 | Ops | `server/data/bulk.sqlite` (empty) is not referenced by configuration. | Left untouched. |

## 4. `monitor_pending` — what it is, answered from the code

1. **What it represents here:** MillionVerifier answered a bulk-API request (in this pipeline: `fileinfo`,
   i.e. *monitoring*) with `{"error":"monitor_pending"}`; `millionVerifierError()` had no rule for it and
   produced the generic 503 "temporarily unavailable (monitor_pending)". MillionVerifier does not document
   the value publicly; the name and context indicate the file is not yet available for status checks.
2. **Is the provider job still running?** Yes — the upload had already returned a `file_id`; an error on
   `fileinfo` says nothing about the file itself.
3. **Is the provider job id persisted?** Yes — `onSubmitted` writes `provider_job_ref` synchronously the
   moment the upload returns, before any monitoring call.
4. **Does re-attachment work after restart?** Yes for the normal path (tests G, `restart: in-flight batch is
   re-attached`), **except** during a registry outage (D6).
5. **Do retries resubmit?** No. Every automatic retry with a stored reference re-attaches. Resubmission only
   happens when there is no reference and the upload was confirmed *not* to have been received.
6. **Are monitoring failures misclassified?** Yes: they were reported as `provider_job_failed` and counted as
   batch attempts (D3), not as submission failures — no double billing, but jobs failed needlessly.

**Production evidence (checked 2026-12-15).** The only batch that failed with *"MillionVerifier is temporarily
unavailable (monitor_pending)"* is job `2f1d60…` (created 2026-12-14 16:09 UTC, later cancelled), and every
`monitor_pending` log line predates the 2026-12-15 03:33 UTC reliability deploy. The old engine counted
`monitor_pending` as an ordinary tick error and failed the provider job after `MAX_TICK_ERRORS = 10`
(about four minutes at the ~25 s poll interval). The generic message advised switching to NeverBounce,
and the batch retry uploaded the file again (job `d1c494…`: provider jobs `cj_8b8…`, then `cj_e19…`).
That is double billing for one batch. Since the deploy, `monitor_pending` is transient. The same file is
watched with back-off (up to `PROVIDER_MONITOR_MAX_BACKOFF_MS`) for up to `PROVIDER_MONITOR_MAX_MS`
(6 h) after the last successful check, and is never uploaded again. If the window runs out, only that
batch fails, with `provider_job_ref` kept, and Resume / Retry re-attach to the same file. Status-check
and time-out messages for an already-uploaded file no longer advise switching provider
(`errors.js monitoringMessage`). Tests cover four cases:
- `monitor_pending` → in progress → finished, with one upload;
- the window running out, then resume re-attaching with completed batches and credits preserved;
- `monitor_pending` while downloading the report;
- no switching advice after an upload.

---

## 5. Implementation plan (minimal changes, no rewrite)

**Provider monitoring (D3, D4, D5, D11, D13)**
- One classifier (`errors.js classifyProviderError`) → `rate_limited, monitor_pending, timeout, network,
  server, malformed, auth, insufficient_credits, ip_blocked, invalid_job, unconfirmed, permanent`.
- Exponential back-off with jitter; `Retry-After` honoured (capped) for MV, NB and the registry.
- Monitoring errors no longer fail anything quickly: transient errors keep monitoring with back-off until
  `PROVIDER_MONITOR_MAX_MS` (default 6 h) passes **without one successful check**, in both the engine
  (`central.tick`) and the runner's own poll loop. They do not consume batch attempts. The UI shows
  "provider temporarily unavailable — still checking".
- Terminal provider states fail the batch at once (no pointless re-attach loop). `canceled`/`error`/
  invalid file id mark the batch `submission_state = provider_failed|provider_lost`; a **user** retry
  then clears the dead reference and submits once. `paused` (MV: insufficient credits) keeps the reference:
  resume the file at MV, then Retry re-attaches.
- Re-attachment tolerates a registry outage (D6): results come from the provider; leads the provider did not
  return stay *pending* (not failed) and are verified in the next round after a registry lookup.

**Rate / concurrency controls (separate, all configurable)**
- Jobs: `BULK_MAX_CONCURRENT_JOBS` (default **3**, validated 1–20). Batches per job: `BULK_BATCH_CONCURRENCY`.
- Provider submissions: `*_MAX_CONCURRENT_SUBMISSIONS` (default 2) nested inside the existing account limiter.
- Provider monitoring: `*_MAX_CONCURRENT_MONITOR_REQUESTS` (4) / `*_MONITOR_REQUESTS_PER_SECOND` (5).
- Registry sync: `EMAIL_REGISTRY_SAVE_RATE_PER_MINUTE` (unchanged) + `EMAIL_REGISTRY_SYNC_CONCURRENCY` (2)
  + a global pause on 429 for `Retry-After`.

**Registry synchronisation (D1, D2, D12)** — migration 3 adds `registry_sync_queue` (additive only):
one row per result to save, tied to job/batch, status `pending → synced | failed`, attempts, next attempt,
last error/HTTP status. Rows are written before the save is attempted; `pending` rows are reloaded on start;
a partial unique index keeps one pending row per email (duplicate detection); background saves call the
registry without its inner retries (no amplification); after `EMAIL_REGISTRY_SYNC_MAX_ATTEMPTS` a row is
`failed` (dead letter) and shown in the UI with a **Retry registry sync** action that re-queues only failed
rows. Provider verification never waits for, or is repeated because of, the registry.

**Runner (D7, D8, D9)** — crash → re-queue after the lease; periodic sweep re-queues orphaned active jobs;
cancel/pause during back-off release this worker's lease and let `settle()` decide; structured JSON logs.

**Database** — configurable busy timeout, SQLite error classification (BUSY/LOCKED/BUSY_SNAPSHOT transient;
FULL/IOERR/READONLY storage; CORRUPT fatal), startup `PRAGMA quick_check`, `scripts/backup-db.mjs`
(`VACUUM INTO`, consistent online snapshot), `/api/diagnostics`.

**UI** — provider-monitoring warning, provider job id, registry-sync status and retry, error category and
last progress time on the job page; registry-sync hint in the job list. No redesign.

---

## 6. What was changed, file by file

`git diff` also contains the concurrency work that was already uncommitted before this audit (see the
baseline above); the list below describes this remediation.

| File | Change | Fixes |
|---|---|---|
| `server/src/errors.js` | `classifyProviderError()` (one category per error), `backoffDelay()` (exponential, equal jitter, never shorter than `Retry-After`), `parseRetryAfter()` (seconds or HTTP date, capped at 15 min), `classifySqliteError()`, `redact()` (masks `key=`/`api=`/`token=` and Bearer tokens in logs). | D3, D11, R6 |
| `server/src/providers/millionverifier.js` | `monitor_pending` → `provider_monitor_pending` (503, transient, **no** "switch provider" advice). `file_not_found` → `provider_job_not_found` (terminal). 429 carries `Retry-After`; 502/504, non-JSON bodies and an upload answered 200 without `file_id` are marked `requestSent: unknown`, so they are never re-uploaded automatically. | D4, D5, D11, D13 |
| `server/src/neverbounce.js` | Same tagging: `Retry-After`, HTTP status, timeout/network reason, unknown-delivery marker. | D11 |
| `server/src/providers/rateLimiter.js` | Timer no longer `unref()`'d. `withRateLimit()` routes uploads through a *submit* lane and status/results through a *monitor* lane, both nested in the account limiter. | D10, R2 |
| `server/src/verification.js` | Per-provider limiters `{account, submit, monitor}`; lane stats in `limiterStats()`; `providerFailureCode()` separates a paused provider job from a failed one. | R2, D5 |
| `server/src/central.js` | Monitoring: transient errors back off and keep checking until `PROVIDER_MONITOR_MAX_MS` passes with no successful check (then `monitor_timeout`); permanent errors fail at once with their real code; the job exposes a `monitor` object (category, last error, since). `resumeBulkJob` no longer needs a registry lookup to re-attach. Registry saves go through the durable journal with job/batch context. | D3, D6, D1 |
| `server/src/services/registrySaveQueue.js` | Rewritten around the journal: one global pause on 429/503 honouring `Retry-After`; saves sent without the client's inner retries; jittered back-off; dead letter after `EMAIL_REGISTRY_SYNC_MAX_ATTEMPTS`; duplicate merge; `retryFailed()`, `stats()`, `stop()`; timer referenced. | D1, D2, D12, D17 |
| `server/src/services/emailRegistryService.js` | Errors carry `httpStatus`/`retryAfterMs`; `save(payload, {retry:false})` for the queue. | D2 |
| `server/src/bulk/registryJournal.js` (new) | Data access for `registry_sync_queue`: add, synced, retrying, failed, reload pending, re-queue failed (per job), per-job stats, purge of old **synced** rows that belong to no job. | D1 |
| `server/src/bulk/db.js` | Migration 3 (below). Configurable busy timeout; `PRAGMA quick_check` at start-up (result in diagnostics/logs); `ROLLBACK` that cannot mask the original error; `sizes()`. | D1, R6 |
| `server/src/bulk/runner.js` | Error classification by kind (storage, database, queue, network, registry, provider, provider_monitoring, verification) with separate retry budgets; monitoring errors do not consume batch attempts; terminal provider states mark `provider_failed`/`provider_lost`; crash in a job loop → re-queued after the lease; periodic sweep of orphaned active jobs; pause/cancel during back-off release the lease and let `settle()` decide; `finalizeJob` refuses to complete a job that still has unverified eligible leads (marks it failed with the batch number); default 3 concurrent jobs; structured JSON logs (job/batch/provider ref as correlation IDs, secrets redacted). | D3, D5, D7, D8, D9, D16 |
| `server/src/bulk/jobs.js` | `clearUnconfirmedSubmission` also clears a dead provider reference on a **user** retry (the batch is then submitted once). Job view: `provider_status`, `provider_issue`, `last_progress_at`, `registry_sync {status, pending, synced, failed, last_error}`, `actions.can_retry_registry_sync`; batch view: `monitor`, `provider_job_ref`, `attempt_count`. `retryRegistrySync()`. | D5, D15, D1 |
| `server/src/bulk/routes.js` | `POST /api/bulk-verification/jobs/:id/registry-sync/retry` (owner-scoped; re-queues only that job's failed rows). | D1 |
| `server/src/bulk/index.js` | Wires journal, sweep and monitor options; `diagnostics()`. | — |
| `server/src/app.js` | `GET /api/diagnostics`: runner capacity/activity, job and registry backlogs, limiter queues, DB integrity/size, memory, load, disk. No keys, tokens, emails or owner data. | Monitoring |
| `server/src/index.js` | Start-up log of concurrency, DB integrity and registry backlog; on SIGTERM the save queue is stopped before the database closes (pending rows stay in SQLite). | D12 |
| `server/src/config.js` | All new limits validated with bounds; out-of-range values fall back to the default with a start-up warning. | D14 |
| `server/scripts/backup-db.mjs` (new), `server/package.json` | `npm run backup:db`: online backup with `VACUUM INTO`, `quick_check` on the copy, row counts reported; never overwrites. | Ops |
| `server/.env.example` | Documents every new variable (defaults shown, commented). | — |
| `client/src/pages/BulkJobDetail.jsx` | "Provider temporarily not reporting progress" banner (says the batch is **not** resubmitted); a status panel showing provider verification and registry sync separately (verified/pending/failed, last progress, credits, retry available; registry synced/pending/failed, last error, **Retry registry sync**); per-batch error category, provider-monitor warning, and a note on what Retry will do with the provider job; provider job ID and attempt number on the current batch. | D15 |
| `client/src/pages/BulkJobs.jsx` | List hints for "provider not reporting" and failed registry sync. | D15 |
| `client/src/pages/BulkVerifier.jsx` | Legacy page: amber notice while the provider is not reporting, instead of a failure. | D15 |
| `client/src/lib/{api,bulkJobs}.js` | `retryRegistrySync()`, `REGISTRY_SYNC_META`, `ERROR_KIND_LABEL`, `batchProviderNote()`. | D15 |
| `server/test/reliability.test.js` (new), `server/test/bulk.api.test.js`, `client/src/lib/bulkJobs.test.js` | New tests (§9). In `bulk.api.test.js` only the fixture's registry back-off was shortened (20–40 ms), because registry errors now use their own, longer default back-off; no assertion was changed. | — |

## 7. Database migration and new environment variables

**Migration 3, `registry_sync_queue`**: runs automatically at start-up inside one transaction and is
recorded in `schema_migrations`. It is **additive only**: one new table and four indexes. No existing
table, column, row, counter or owner is touched. The previous code ignores the table, so the old version
runs unchanged against a migrated database.

Rollback of the schema is optional and only needed for a fully clean state (after a backup):
```sql
DROP TABLE IF EXISTS registry_sync_queue;
DELETE FROM schema_migrations WHERE id = 3;
```
Doing so discards any registry saves still queued, so drain the queue first (`/api/diagnostics` →
`registry.saveQueue.journal.pending` = 0) or accept re-verifying those emails later.

**Migration 4, `bulk_job_display_name`** (job labels feature, deployed with this change):
`ALTER TABLE bulk_verification_jobs ADD COLUMN display_name TEXT` (nullable, no default, no backfill).
Existing rows are not rewritten; their label is derived on read from the uploaded file name. The old code
ignores the column, so no rollback SQL is needed. If one is wanted anyway, SQLite ≥ 3.35 can run
`ALTER TABLE bulk_verification_jobs DROP COLUMN display_name; DELETE FROM schema_migrations WHERE id = 4;`
after a backup. That discards renamed labels only.

**New environment variables.** All are optional. Defaults apply when unset. Nothing in the production
`.env` has to change.

| Variable | Default | Range | Purpose |
|---|---|---|---|
| `BULK_MAX_CONCURRENT_JOBS` | **3** (was 5 in the working copy, 1 in `.env.example`) | 1–20 | Jobs verifying at once (existing variable; now bounded). **If production `.env` sets it, that value wins.** |
| `BULK_BATCH_CONCURRENCY` | 1 | 1–5 | Batches of one job in flight |
| `BULK_LEASE_MS` | 120000 | 10 s–30 min | Batch lease |
| `BULK_POLL_MS` | 3000 | 250–60000 | Existing; now bounded |
| `BULK_DB_BUSY_TIMEOUT_MS` | 10000 | 1–120 s | SQLite busy timeout (was fixed 5000) |
| `BULK_SWEEP_MS` | 60000 | 5 s–30 min | Orphaned-job sweep interval |
| `PROVIDER_MONITOR_MAX_MS` | 21600000 (6 h) | 60 s–48 h | Max time without one successful status check before a batch fails with `monitor_timeout` |
| `PROVIDER_MONITOR_MAX_BACKOFF_MS` | 60000 | 1 s–15 min | Cap of the monitoring back-off |
| `MILLIONVERIFIER_` / `NEVERBOUNCE_MAX_CONCURRENT_SUBMISSIONS` | 2 | 1–20 | Provider uploads at once |
| `MILLIONVERIFIER_` / `NEVERBOUNCE_MAX_CONCURRENT_MONITOR_REQUESTS` | 4 | 1–50 | Status/results requests at once |
| `MILLIONVERIFIER_` / `NEVERBOUNCE_MONITOR_REQUESTS_PER_SECOND` | 5 | 1–100 | Status/results request rate |
| `EMAIL_REGISTRY_SYNC_CONCURRENCY` | 2 | 1–10 | Registry saves in flight |
| `EMAIL_REGISTRY_SYNC_MAX_ATTEMPTS` | 12 | 1–100 | Attempts before a record is marked failed (dead letter) |
| `EMAIL_REGISTRY_SYNC_MAX_BACKOFF_MS` | 600000 | 1 s–60 min | Cap of the registry back-off |

Existing provider limits (`*_MAX_CONCURRENT_REQUESTS` 10, `*_REQUESTS_PER_SECOND` 20) and
`EMAIL_REGISTRY_SAVE_RATE_PER_MINUTE` are unchanged. No provider rate was raised.

## 8. Production checklist (run on the VPS; all read-only)

```bash
cd /home/verifier/htdocs/verifier.saasdev.tech
systemctl status verifier-api --no-pager            # one active instance, its ExecStart and WorkingDirectory
systemctl cat verifier-api                          # Environment=/EnvironmentFile= overriding server/.env?
pgrep -af "node.*src/index.js"                      # exactly ONE server process (R3)
node --version                                      # must be >= 22.13 (node:sqlite)
git status --short && git log -1 --oneline          # deployed commit; .env must be untracked (it is in .gitignore)
grep -E '^(BULK_|PROVIDER_|EMAIL_REGISTRY_(SYNC|SAVE|FALLBACK|ENABLED)|[A-Z]+_(MAX_CONCURRENT|REQUESTS_PER|MONITOR))' server/.env
                                                    # names/limits only: do not print keys or tokens
ls -la server/data/                                 # bulk-verification.sqlite (+ -wal/-shm); bulk.sqlite left alone (R7)
df -h server/data server/storage                    # free space for DB, WAL, backups and result files
sudo nginx -T 2>/dev/null | grep -nA15 'verifier.saasdev.tech'   # is /api protected (auth / allow-list)? (R1)
journalctl -u verifier-api --since "24 hours ago" | grep -cE 'monitor_pending|429|registry'   # current error rates
```

## 9. Test evidence

All tests use mocks: a fake engine, or the real MillionVerifier/NeverBounce adapters against a stubbed
`fetch`. **No real provider or registry request was made.**

```
server: npm test   ->  tests 137 · pass 133 · fail 0 · cancelled 0 · skipped 4   (≈25 s; same result on 3 runs)
        skipped = the 4 Laravel live-integration tests, which need REGISTRY_IT_URL
client: npm test   ->  tests 6 · pass 6 · fail 0
client: npm run build -> ok (vite, 1612 modules)
backup: scripts/backup-db.mjs on a migrated scratch database -> ok, integrity "ok", row counts equal
```

`server/test/reliability.test.js` (32 tests) covers:
- **Concurrency**: with 3 slots, three jobs run at once while a 4th waits, and nothing runs twice; a crashed job loop (SQLITE_BUSY while claiming) is re-queued and completes without affecting other jobs; a completed job never runs again. Failure/pause/cancel isolation between jobs and duplicate claiming are covered by the existing `bulk.concurrency.test.js`, which now completes; it previously had 2 cancelled tests.
- **Providers** (real adapters): `monitor_pending`, 429 with `Retry-After`, and 503 during monitoring with the registry on and off. In every case the job completes with **one** upload. Upload 503/429 are retried safely. Insufficient credits / paused file → resume re-attaches without re-upload. A file cancelled at the provider → a user retry submits exactly once. Restart → re-attach. `monitor_timeout` after the configured window. Permanent errors fail at once with their own code. Error classification and back-off/jitter/Retry-After helpers.
- **Registry**: 429 pauses all saves; outage → results kept, job completes, records synced later; partial success, then manual retry of only the failed rows; duplicates merged; dead letter; restart reloads pending rows; outage during a bulk job + retry endpoint; lookup outage before submission (no paid call).
- **Lifecycle**: finalize guard (D16), pause during back-off, cancel during back-off.
- **Database**: SQLITE_BUSY handling, rollback and error classification, migration 3 is additive.
- **Files**: 5,000/10,000 leads accepted and 10,001 rejected (10,000 cap), invalid CSV, and 1,000 leads with 200 duplicates checked for export accuracy and folder placement.

## 10. Deployment and rollback

**Expected downtime:** one service restart (a few seconds). Jobs that are running are re-attached
automatically after the restart. Batches with a provider job ID are **not** uploaded again. Pending
registry rows are reloaded.

**Timing of this first restart:** the version that is running now keeps registry saves **in memory only**
(D1), so anything still queued when it stops is lost (those emails would be verified and paid again
later). Deploy when no bulk job is running and the registry has been reachable for a few minutes (no recent
`registry` / `429` lines in `journalctl -u verifier-api`). From this version on, queued saves are stored in
SQLite and survive restarts.

```bash
cd /home/verifier/htdocs/verifier.saasdev.tech
# 1. Backup (online, consistent; never overwrites)
cd server && npm run backup:db && cd ..       # prints {"ok": true, "backup": ".../server/data/backups/..."}
# 2. Remember the current commit for rollback
git rev-parse HEAD > ~/verifier-api.previous-commit
# 3. Update code (git does not touch server/.env: it is untracked and ignored)
git pull --ff-only
# 4. Dependencies (no new packages) and client build, as your deployment already does, e.g.:
(cd server && npm ci --omit=dev) && (cd client && npm ci && npm run build)
# 5. Optional: run the test suite on the server (uses mocks only, no paid calls)
(cd server && npm test)
# 6. Restart once
sudo systemctl restart verifier-api
# 7. Verify
journalctl -u verifier-api -n 50 --no-pager    # start-up lines: providers, registry, bulk concurrency; no integrity error
curl -s http://127.0.0.1:${PORT:-4000}/api/diagnostics | head -c 2000   # PORT as set in server/.env
```

After the deploy, check in the UI that existing jobs, counts, folders and downloads are unchanged. A
running job should show progress, or the amber "provider not reporting" notice. The registry panel
should show *completed* or *pending* for each job.

**Rollback** (code only; the migrated database works with the old code):
```bash
cd /home/verifier/htdocs/verifier.saasdev.tech
git checkout --detach "$(cat ~/verifier-api.previous-commit)"     # server/.env is untracked: untouched
(cd server && npm ci --omit=dev) && (cd client && npm ci && npm run build)
sudo systemctl restart verifier-api
# later, to return to the normal workflow: git checkout main && git pull --ff-only
```
After a rollback, rows still pending in `registry_sync_queue` are not sent by the old code, so roll back
only once `/api/diagnostics` shows the journal is drained. Restoring the database backup is needed only if
the database itself is damaged: stop the service, keep the current file aside, then copy the backup to
`server/data/bulk-verification.sqlite` and remove stale `-wal`/`-shm` files. Jobs created after the backup
would be lost, so do not do this for a code-only problem.

## 11. Known limitations

- **No authentication** in the app (R1). The proxy must protect it.
- Imports are capped at 10,000 leads (R5). Larger files are rejected with a clear error, not split.
- Legacy `/api/verify/bulk` jobs remain in memory (R4); only Bulk Verification Jobs are durable.
- One process per database (R3). A second instance would be safe for batches, but could send the same registry row twice (harmless upsert).
- `monitor_pending` is undocumented by MillionVerifier. It is treated as transient, based on code and context. If it ever means something terminal, the job will wait up to `PROVIDER_MONITOR_MAX_MS` before failing; it is never re-uploaded.
- An upload whose delivery is unknown (timeout, 502/504, 200 without `file_id`) is **not** retried automatically. The batch fails with "unconfirmed" and a person must check the provider dashboard before retrying, to avoid paying twice.
- Nothing was run against the production server, its `.env`, or real provider/registry accounts. §8 lists what to verify there.
