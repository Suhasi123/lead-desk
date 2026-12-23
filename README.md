# Lead Desk

Lead Desk collects enquiries from the contact forms on client websites, lists them for the sales and accounts teams, and emails the sales head a summary of the previous day's leads every morning.

## Requirements

- Node.js 22.13 or later (the app uses the built-in `node:sqlite` module)
- npm

No accounts, API keys or paid services are needed.

## Setup

```bash
npm install
npm run seed      # creates data/lead-desk.db with sample users and leads
```

Run the API and the web app in two terminals:

```bash
npm run server    # API on http://localhost:4000
npm run web       # web app on http://localhost:5173
```

Run the tests:

```bash
npm test
```

## Using the app

There is no login screen. Pick a user from the "Signed in as" menu at the top; the web app sends that user's id in the `x-user-id` header.

| User | Role | Team |
|---|---|---|
| Asha Rao | admin | sales |
| Ravi Menon | manager | sales |
| Meera Shah | manager | accounts |
| Kabir Singh | member | sales |
| Neha Iyer | member | accounts |

The "Enquiry form" page is the same form that is embedded on client websites.

Emails are not really sent. They are written to the `outbox` table, so you can see them with any SQLite viewer or with:

```bash
node -e "const {DatabaseSync}=require('node:sqlite');console.table(new DatabaseSync('data/lead-desk.db').prepare('select * from outbox order by id desc limit 10').all())"
```

## Project layout

```
server/
  app.js              routes
  db.js               database connection and migration runner
  migrate.js          applies pending migrations (npm run migrate)
  seed.js             sample data
  lib/access.js       who can see which leads
  lib/digest.js       daily lead summary
  lib/mailer.js       email sending
  migrations/         SQL migrations, applied in name order
web/src/              React app
test/                 tests (node:test)
```

## Database changes

Add a new numbered file to `server/migrations/`. The runner records each applied file in `schema_migrations` and never runs it again, so a migration that has already run in production must not be edited.

## Production

- The API runs on AWS Lambda in the Mumbai region (ap-south-1). Do not assume the runtime's local timezone is IST — digest and daily-counter logic explicitly calculate IST (`+05:30`) boundaries independently of the server clock.
- Lambda runs several copies of the API at the same time and routes each request to any of them. Copies that sit idle are frozen and later shut down.
- The database is a hosted SQLite service. Every query is a network round trip of about 10 ms.
- A scheduler calls `POST /api/internal/digest` every day at 9:00 AM IST.
- The enquiry form is embedded on several client websites. Mobile users on slow connections often tap Send more than once.
- Migrations `001` to `003` have already been applied in production; `004_submission_idempotency.sql` and `005_backfill_note_content.sql` are new migrations to apply.

## Fixes & regression coverage

Details are documented in [INCIDENTS.md](./INCIDENTS.md). Summary:

1. **Daily digest timezone (`server/lib/digest.js`, `test/digest.test.js`):** Start boundary explicitly uses `+05:30` instead of local midnight. Verified under a `TZ=UTC` child process.
2. **Daily lead counter (`server/app.js`, `test/leads.test.js`):** `GET /api/stats` counts persisted `leads` rows for the current IST day instead of reading process-local memory.
3. **Leads list N+1 queries (`server/app.js`, `test/helpers.js`, `test/leads.test.js`):** `GET /api/leads` uses a single SQL query with `LEFT JOIN` and a correlated `COUNT(*)` subquery. Verified with query instrumentation (`<= 2` queries).
4. **Team-based authorization (`server/lib/access.js`, `server/app.js`, `test/leads.test.js`):** Restricted managers to their own team and applied `leadScope(req.user)` to `GET /api/leads/:id` and `POST /api/leads/:id/notes` (18 HTTP-level tests).
5. **Legacy note content (`server/migrations/005_backfill_note_content.sql`, `server/seed.js`, `test/leads.test.js`):** Added forward migration `005` to backfill `NULL`/empty `notes.content` from `notes.body` without overwriting non-empty content or editing migration `003`. Updated `seed.js` to populate both columns.
6. **Submission idempotency (`server/migrations/004_submission_idempotency.sql`, `server/app.js`, `web/src/EnquiryForm.jsx`, `test/leads.test.js`):** Added a partial unique index on non-`NULL` `leads.submission_id`, atomic insert-first `ON CONFLICT ... DO NOTHING` handling before sending email, and submit button disabling / double-click guarding in the form.
