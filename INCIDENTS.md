# Incident Report

This document summarizes the six reported Lead Desk issues, their confirmed root causes, the implemented fixes, and the automated regression tests covering each issue. All findings are grounded in the repository source code and local test runs (`node:test`). No production deployment verification is claimed here.

---

## Bug 1: Late-night / early-morning leads missing from daily digest

- **Observed symptom:** Leads arriving after midnight IST were missing from the next morning's 9:00 AM IST daily summary email.
- **Investigation & reproduction:** Inspected `digestWindow()` and `runDigest()` in `server/lib/digest.js`. Added two regression tests in `test/digest.test.js` that execute in an isolated child Node.js process with `TZ=UTC` (without modifying the parent process timezone) using execution time `2026-12-23T03:30:00.000Z` (09:00 IST). Before the fix, both failed under UTC:
  - `digestWindow()` returned `start = 2026-12-22T00:00:00.000Z` instead of `2026-12-21T18:30:00.000Z`.
  - `runDigest()` returned `count = 1` instead of `3`, dropping leads created between `00:00` and `05:30` IST.
- **Confirmed root cause:** `server/lib/digest.js` computed `end` with an explicit IST offset (`${ymd}T23:59:59.999+05:30`), but computed `start` without an offset (`new Date(`${ymd}T00:00:00`)`), assuming the server's local timezone was IST. On a UTC runtime (such as AWS Lambda's default), the start boundary shifted forward by 5 hours 30 minutes to `05:30:00 IST`.
- **Implemented fix:** Updated `digestWindow()` in `server/lib/digest.js` to specify an explicit IST offset on the start boundary:
  - `const start = new Date(`${ymd}T00:00:00.000+05:30`);`
  - Kept the existing `ymd` date calculation, end boundary (`${ymd}T23:59:59.999+05:30`), and email formatting unchanged.
- **Regression tests (`test/digest.test.js`):**
  - `digestWindow returns exact IST day boundaries in UTC when runtime timezone is UTC` — asserts `tzOffset === 0`, `ymd === '2026-12-22'`, `start === '2026-12-21T18:30:00.000Z'`, and `end === '2026-12-22T18:29:59.999Z'`.
  - `runDigest includes only leads within the intended IST calendar day when runtime timezone is UTC` — inserts boundary leads immediately before/at start, after midnight IST, at end, and immediately after end; verifies only the three in-window leads are included in both the return value and the mocked email subject/body.

---

## Bug 2: Today's lead counter resets to zero across instances / restarts

- **Observed symptom:** The dashboard's "Leads today" counter worked locally on a single process but sometimes reset to zero on the live site.
- **Investigation & reproduction:** Inspected `createApp()`, `POST /api/leads`, and `GET /api/stats` in `server/app.js`. Added a date-independent regression test in `test/leads.test.js` that seeds four leads directly into SQLite (1 ms before IST start, at exact IST start, during the IST day, and at the exclusive next-midnight IST end) *before* creating the app. Before the fix, `GET /api/stats` returned `{ leadsToday: 0 }` instead of `{ leadsToday: 2 }`.
- **Confirmed root cause:** `leadsToday` and `counterDay` were stored as process-local closure variables inside `createApp()`. Multiple concurrent Lambda instances and cold restarts do not share in-memory state, and `GET /api/stats` also did not check for day rollover (rollover ran only in `POST /api/leads`) and relied on local-timezone `toDateString()`.
- **Implemented fix:** Updated `server/app.js`:
  - Removed the in-memory `leadsToday` and `counterDay` variables and the counter update block from `POST /api/leads`.
  - Added `IST_OFFSET_MS = 5.5 * 60 * 60 * 1000` and updated `GET /api/stats` to compute the current IST calendar day from the injected `clock()`, derive explicit `+05:30` start and exclusive next-midnight end boundaries as UTC ISO strings, and query `SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?`.
  - Response shape remains `{ leadsToday: count }`. No schema changes or migrations were required.
- **Regression test (`test/leads.test.js`):**
  - `GET /api/stats computes leadsToday from persisted leads for the current IST day` — computes IST boundaries dynamically from `new Date()`, verifies the initial count is `2` (excluding out-of-window leads), submits a new lead via `POST /api/leads`, and verifies the count updates to `3`.

---

## Bug 3: Slow leads list due to N+1 database queries

- **Observed symptom:** Loading the leads list took several seconds with a few hundred leads (hosted SQLite has ~10 ms per query round trip).
- **Investigation & reproduction:** Inspected `GET /api/leads` in `server/app.js`. Added optional `trackQueries` instrumentation in `test/helpers.js` (a `Proxy` around `DatabaseSync` and prepared statements counting `get`, `all`, and `run` executions) and a regression test in `test/leads.test.js` with 4 sales leads (3 assigned, 1 unassigned) and 3 notes. Before the fix, the test failed with **9** executed queries instead of at most 2 (1 auth query + 1 leads query + 3 owner lookups + 4 note-count queries).
- **Confirmed root cause:** `GET /api/leads` ran a `SELECT * FROM leads` query and then, inside `leads.map(...)`, executed a separate owner-name query for every assigned lead and a separate `COUNT(*)` query on `notes` for every lead.
- **Implemented fix:** Replaced the loop in `GET /api/leads` (`server/app.js`) with a single SQL query:
  - `SELECT leads.*, owner.name AS owner_name, COALESCE((SELECT COUNT(*) FROM notes WHERE notes.lead_id = leads.id), 0) AS notes_count FROM leads LEFT JOIN users AS owner ON owner.id = leads.owner_id WHERE ${scope.where} ORDER BY leads.created_at DESC`
  - Preserves `leadScope(req.user)` filtering, descending `created_at` ordering, and the exact API response shape. No migration or indexes were added.
- **Regression test (`test/leads.test.js`):**
  - `GET /api/leads returns owner names and note counts without N+1 queries` — asserts exact `owner_name` (including `null`) and `notes_count` (including `0`) values and verifies `queryCount <= 2` (auth query + leads list query).

---

## Bug 4: Sales managers can see Accounts team leads

- **Observed symptom:** A sales manager could view leads belonging to the Accounts team.
- **Investigation & reproduction:** Inspected `server/lib/access.js` and the lead/note endpoints in `server/app.js`. Added 18 HTTP-level regression tests in `test/leads.test.js` using deterministic users (`admin`, sales/accounts `manager`, sales/accounts `member`) and 6 deterministic leads across both teams. Before the fix, 10 of those tests failed:
  - Managers saw both teams' leads in `GET /api/leads`.
  - Both managers and members could read out-of-scope leads via `GET /api/leads/:id` (`200` instead of `404`).
  - Both managers and members could post notes to out-of-scope leads via `POST /api/leads/:id/notes` (`201` instead of `404`).
- **Confirmed root cause:**
  1. `leadScope(user)` in `server/lib/access.js` returned `{ where: '1 = 1', params: [] }` for both `'admin'` and `'manager'`, instead of restricting managers to `leads.team = ?`.
  2. `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js` queried by `id` alone without applying `leadScope(req.user)`.
- **Implemented fix:**
  - Updated `leadScope(user)` in `server/lib/access.js` so `admin` receives `{ where: '1 = 1', params: [] }`, `manager` receives `{ where: 'leads.team = ?', params: [user.team] }`, and `member` (default fallthrough) receives `{ where: 'leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)', params: [user.team, user.id] }`. All values are parameterized.
  - Updated `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js` to combine `leads.id = ? AND (${scope.where})` with bound parameters and return `404` `{ error: 'Lead not found' }` for missing or out-of-scope leads without disclosing existence or inserting unauthorized notes.
- **Regression tests (`test/leads.test.js`):** 18 tests verifying list, direct-read, and note-creation permissions and denials for admin, sales manager, accounts manager, sales member, and accounts member.

---

## Bug 5: Existing notes become empty after migration 003

- **Observed symptom:** Lead notes created before the latest migration appeared empty after migration `003_notes_content.sql` ran.
- **Investigation & reproduction:** Inspected `server/migrations/003_notes_content.sql`, `server/seed.js`, and the note endpoints in `server/app.js`. Added a staged migration test in `test/leads.test.js` that applies `001`–`002`, inserts a legacy note using only `body`, then applies `003`–`004`. Before the fix, `notes.content` remained `null` instead of matching the original `body`.
- **Confirmed root cause:**
  1. `server/migrations/003_notes_content.sql` added nullable column `content TEXT` (initialized to `NULL` for all existing rows) and then ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`, which matched zero rows.
  2. `server/seed.js` still inserted notes into `(lead_id, author_id, body, created_at)` without populating `content`.
  3. Because migrations `001`–`003` had already been applied in production and recorded in `schema_migrations`, the migration runner (`server/db.js`) skips them on already-migrated databases. Editing `003_notes_content.sql` in place would not fix existing production databases and violates immutable migration history.
- **Implemented fix:**
  - Added a new forward migration `server/migrations/005_backfill_note_content.sql`:
    ```sql
    UPDATE notes
    SET content = body
    WHERE content IS NULL OR content = '';
    ```
    This repairs legacy rows with `NULL` or empty `content` without overwriting any non-empty `content`. Migrations `001`–`004` were left untouched.
  - Updated `server/seed.js` so seeded notes insert the same text into both `body` and `content`.
- **Regression test (`test/leads.test.js`):**
  - `legacy notes created before migration 003 retain their text in notes.content after migrating` — stages migrations `001`–`002` (inserts legacy `body`-only note), then `003`–`004` (inserts a second note with distinct non-empty `content`), then `005`; verifies the legacy note is backfilled and the second note's existing non-empty `content` is unchanged.

---

## Bug 6: Duplicate enquiry submissions and duplicate thank-you messages

- **Observed symptom:** Slow mobile connections and repeated taps on the Send button created duplicate leads and sent duplicate thank-you emails.
- **Investigation & reproduction:** Inspected `server/migrations/001_init.sql`, `server/app.js` (`POST /api/leads`), `server/lib/mailer.js`, and `web/src/EnquiryForm.jsx`. Added 7 regression tests in `test/leads.test.js` covering first submission, repeated submission, concurrent submissions, missing `submission_id`, distinct `submission_id`s, validation, and migration `004`. Before the fix, repeated submissions returned `201` (creating duplicates), concurrent submissions returned `[201, 201]`, and migration `004` did not exist.
- **Confirmed root cause:**
  1. `leads.submission_id` in `server/migrations/001_init.sql` had no `UNIQUE` constraint or unique index.
  2. `POST /api/leads` never deduplicated on `submission_id` and ran `await mailer.send(...)` *before* inserting into `leads`, creating an async race window where concurrent requests both sent emails and inserted rows.
  3. `web/src/EnquiryForm.jsx` did not disable the submit button or guard against overlapping submit calls.
- **Implemented fix:**
  - Added `server/migrations/004_submission_idempotency.sql` creating a partial unique index `idx_leads_submission_id` on `leads (submission_id) WHERE submission_id IS NOT NULL`, enforcing uniqueness across all Lambda instances while preserving multiple `NULL` values.
  - Updated `POST /api/leads` in `server/app.js` to normalize non-empty trimmed `submission_id` (else `null`) and execute an atomic insert-first statement:
    `INSERT INTO leads (...) VALUES (...) ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`
    - On conflict (`result.changes === 0`), it looks up the existing row by `submission_id` and returns HTTP `200` with `{ id: existing.id }` without sending an email (falling back to `409` if no row is found).
    - Only the winning insert (`result.changes === 1`) calls `await mailer.send(...)` and returns HTTP `201`. No transaction is held open across the async mailer call.
    - Requests without `submission_id` insert `NULL` and still create a new lead and email each time.
  - Updated `web/src/EnquiryForm.jsx` to track `submitting` state (disabling the Send button and showing `Sending...`) plus a `useRef` guard to block synchronous double-clicks; form data and `submissionId` are retained on failure and reset/regenerated only after success.
- **Limitations:** With the current asynchronous, fire-and-forget `mailer.send(...)` interface running after the DB insert commits, this design prevents **duplicate** thank-you emails for duplicate or concurrent submissions, but it does **not** guarantee strict **exactly-once** external email delivery. If the process crashes or the email provider call fails after the lead row commits, no email is sent and subsequent retries with the same `submission_id` return `200` without re-sending. Strict exactly-once delivery would require a persistent outbox/job table with retries or provider-side idempotency keys.
- **Regression tests (`test/leads.test.js`):**
  - First submission with `submission_id` returns `201` (1 lead, 1 outbox row).
  - Repeated submission with same `submission_id` returns `200` with original lead ID (still 1 lead, 1 outbox row).
  - Concurrent submissions with same `submission_id` return `[200, 201]` with identical lead ID (1 lead, 1 outbox row).
  - Submissions without `submission_id` create separate leads and outbox rows.
  - Submissions with different `submission_id`s create separate leads and outbox rows.
  - Invalid payloads return `400` without creating leads or outbox rows.
  - Migration `004` preserves existing `NULL` `submission_id` rows, allows additional `NULL`s, and rejects duplicate non-`NULL` `submission_id`s.
