import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const DIGEST_MODULE_URL = new URL('../server/lib/digest.js', import.meta.url).href;
const DB_MODULE_URL = new URL('../server/db.js', import.meta.url).href;
const RUN_TIME_ISO = '2026-12-23T03:30:00.000Z'; // 2026-12-23 09:00:00 IST

function runInUtc(script) {
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  return JSON.parse(output);
}

test('digestWindow returns exact IST day boundaries in UTC when runtime timezone is UTC', () => {
  const result = runInUtc(`
    import { digestWindow } from ${JSON.stringify(DIGEST_MODULE_URL)};
    const { ymd, start, end } = digestWindow(new Date(${JSON.stringify(RUN_TIME_ISO)}));
    console.log(JSON.stringify({
      tzOffset: new Date().getTimezoneOffset(),
      ymd,
      start: start.toISOString(),
      end: end.toISOString(),
    }));
  `);

  assert.equal(result.tzOffset, 0);
  assert.equal(result.ymd, '2026-12-22');
  assert.equal(result.start, '2026-12-21T18:30:00.000Z');
  assert.equal(result.end, '2026-12-22T18:29:59.999Z');
});

test('runDigest includes only leads within the intended IST calendar day when runtime timezone is UTC', async () => {
  const result = runInUtc(`
    import { openDb, migrate } from ${JSON.stringify(DB_MODULE_URL)};
    import { runDigest } from ${JSON.stringify(DIGEST_MODULE_URL)};

    const db = openDb(':memory:');
    migrate(db);

    const insertLead = db.prepare(
      'INSERT INTO leads (id, name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    // Just before 2026-12-22 00:00:00.000 IST (excluded)
    insertLead.run(1, 'Before Start', 'before@mail.example', 'msg', 'sales', '2026-12-21T18:29:59.999Z');
    // Exact start: 2026-12-22 00:00:00.000 IST (included)
    insertLead.run(2, 'At Start', 'start@mail.example', 'msg', 'sales', '2026-12-21T18:30:00.000Z');
    // Early morning IST: 2026-12-22 01:30:00.000 IST (included)
    insertLead.run(3, 'After Midnight IST', 'night@mail.example', 'msg', 'accounts', '2026-12-21T20:00:00.000Z');
    // Exact end: 2026-12-22 23:59:59.999 IST (included)
    insertLead.run(4, 'At End', 'end@mail.example', 'msg', 'sales', '2026-12-22T18:29:59.999Z');
    // Just after 2026-12-22 23:59:59.999 IST (excluded)
    insertLead.run(5, 'After End', 'after@mail.example', 'msg', 'sales', '2026-12-22T18:30:00.000Z');

    const sent = [];
    const mailer = {
      async send(msg) {
        sent.push(msg);
      },
    };

    const summary = await runDigest(db, mailer, new Date(${JSON.stringify(RUN_TIME_ISO)}));
    db.close();

    console.log(JSON.stringify({
      tzOffset: new Date().getTimezoneOffset(),
      summary,
      sent,
    }));
  `);

  assert.equal(result.tzOffset, 0);
  assert.equal(result.summary.date, '2026-12-22');
  assert.equal(result.summary.count, 3);
  assert.deepEqual(
    result.summary.leads.map((l) => l.id),
    [2, 3, 4],
  );

  assert.equal(result.sent.length, 1);
  assert.equal(result.sent[0].subject, 'Lead summary for 2026-12-22');
  assert.ok(result.sent[0].body.startsWith('3 new leads on 2026-12-22:\n'));
  assert.ok(result.sent[0].body.includes('At Start (start@mail.example)'));
  assert.ok(result.sent[0].body.includes('After Midnight IST (night@mail.example)'));
  assert.ok(result.sent[0].body.includes('At End (end@mail.example)'));
  assert.ok(!result.sent[0].body.includes('before@mail.example'));
  assert.ok(!result.sent[0].body.includes('after@mail.example'));
});
