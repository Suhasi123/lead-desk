import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

const USERS = {
  asha: { id: 1, role: 'admin', team: 'sales' },
  ravi: { id: 2, role: 'manager', team: 'sales' },
  meera: { id: 3, role: 'manager', team: 'accounts' },
  kabir: { id: 4, role: 'member', team: 'sales' },
  neha: { id: 5, role: 'member', team: 'accounts' },
};

async function startAuthFixture() {
  const t = await startTestServer();
  for (const user of Object.values(USERS)) {
    addUser(t.db, user);
  }

  const insertLead = t.db.prepare(
    'INSERT INTO leads (id, name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  const leads = {
    salesKabir: {
      id: 101,
      name: 'Sales Lead Kabir',
      email: 'sales.kabir@mail.example',
      message: 'Need a website redesign',
      team: 'sales',
      owner_id: USERS.kabir.id,
      created_at: '2026-12-20T10:00:00.000Z',
    },
    salesRavi: {
      id: 102,
      name: 'Sales Lead Ravi',
      email: 'sales.ravi@mail.example',
      message: 'Enterprise quote request',
      team: 'sales',
      owner_id: USERS.ravi.id,
      created_at: '2026-12-20T11:00:00.000Z',
    },
    salesUnassigned: {
      id: 103,
      name: 'Sales Lead Unassigned',
      email: 'sales.open@mail.example',
      message: 'General sales enquiry',
      team: 'sales',
      owner_id: null,
      created_at: '2026-12-20T12:00:00.000Z',
    },
    accountsNeha: {
      id: 201,
      name: 'Accounts Lead Neha',
      email: 'accounts.neha@mail.example',
      message: 'Invoice correction needed',
      team: 'accounts',
      owner_id: USERS.neha.id,
      created_at: '2026-12-20T13:00:00.000Z',
    },
    accountsMeera: {
      id: 202,
      name: 'Accounts Lead Meera',
      email: 'accounts.meera@mail.example',
      message: 'Annual billing review',
      team: 'accounts',
      owner_id: USERS.meera.id,
      created_at: '2026-12-20T14:00:00.000Z',
    },
    accountsUnassigned: {
      id: 203,
      name: 'Accounts Lead Unassigned',
      email: 'accounts.open@mail.example',
      message: 'Payment failed on portal',
      team: 'accounts',
      owner_id: null,
      created_at: '2026-12-20T15:00:00.000Z',
    },
  };

  for (const lead of Object.values(leads)) {
    insertLead.run(lead.id, lead.name, lead.email, lead.message, lead.team, lead.owner_id, lead.created_at);
  }

  function noteCount(leadId) {
    return t.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE lead_id = ?').get(leadId).n;
  }

  return { ...t, leads, noteCount };
}

function sortedIds(rows) {
  return rows.map((row) => row.id).sort((a, b) => a - b);
}

// --- Admin (Asha) ---

test('admin can list leads from both sales and accounts', async () => {
  const f = await startAuthFixture();
  try {
    const res = await f.request('/api/leads', { userId: USERS.asha.id });
    assert.equal(res.status, 200);
    assert.deepEqual(sortedIds(res.body), [101, 102, 103, 201, 202, 203]);
    assert.equal(res.body.filter((l) => l.team === 'sales').length, 3);
    assert.equal(res.body.filter((l) => l.team === 'accounts').length, 3);
  } finally {
    await f.close();
  }
});

test('admin can access individual leads and add notes for both teams', async () => {
  const f = await startAuthFixture();
  try {
    for (const target of [f.leads.salesKabir, f.leads.accountsNeha]) {
      const getRes = await f.request(`/api/leads/${target.id}`, { userId: USERS.asha.id });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body.id, target.id);
      assert.equal(getRes.body.team, target.team);
      assert.equal(getRes.body.name, target.name);
      assert.deepEqual(getRes.body.notes, []);

      const noteText = `Admin follow-up on ${target.id}`;
      const noteRes = await f.request(`/api/leads/${target.id}/notes`, {
        method: 'POST',
        userId: USERS.asha.id,
        body: { text: noteText },
      });
      assert.equal(noteRes.status, 201);
      assert.equal(typeof noteRes.body.id, 'number');

      const afterRes = await f.request(`/api/leads/${target.id}`, { userId: USERS.asha.id });
      assert.equal(afterRes.status, 200);
      assert.equal(afterRes.body.notes.length, 1);
      assert.equal(afterRes.body.notes[0].text, noteText);
      assert.equal(afterRes.body.notes[0].author, `User ${USERS.asha.id}`);
    }
  } finally {
    await f.close();
  }
});

// --- Sales Manager (Ravi) ---

test('sales manager can list sales leads and not accounts leads', async () => {
  const f = await startAuthFixture();
  try {
    const res = await f.request('/api/leads', { userId: USERS.ravi.id });
    assert.equal(res.status, 200);
    assert.deepEqual(sortedIds(res.body), [101, 102, 103]);
    assert.ok(res.body.every((l) => l.team === 'sales'));
  } finally {
    await f.close();
  }
});

test('sales manager can access and add notes to sales leads', async () => {
  const f = await startAuthFixture();
  try {
    const getRes = await f.request(`/api/leads/${f.leads.salesKabir.id}`, { userId: USERS.ravi.id });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.id, f.leads.salesKabir.id);
    assert.equal(getRes.body.team, 'sales');

    const noteRes = await f.request(`/api/leads/${f.leads.salesKabir.id}/notes`, {
      method: 'POST',
      userId: USERS.ravi.id,
      body: { text: 'Manager review' },
    });
    assert.equal(noteRes.status, 201);
    assert.equal(f.noteCount(f.leads.salesKabir.id), 1);

    const afterRes = await f.request(`/api/leads/${f.leads.salesKabir.id}`, { userId: USERS.ravi.id });
    assert.equal(afterRes.body.notes[0].text, 'Manager review');
  } finally {
    await f.close();
  }
});

test('sales manager cannot access an accounts lead directly by ID', async () => {
  const f = await startAuthFixture();
  try {
    const res = await f.request(`/api/leads/${f.leads.accountsNeha.id}`, { userId: USERS.ravi.id });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Lead not found' });
  } finally {
    await f.close();
  }
});

test('sales manager cannot add notes to an accounts lead', async () => {
  const f = await startAuthFixture();
  try {
    const res = await f.request(`/api/leads/${f.leads.accountsNeha.id}/notes`, {
      method: 'POST',
      userId: USERS.ravi.id,
      body: { text: 'Should not be saved' },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Lead not found' });
    assert.equal(f.noteCount(f.leads.accountsNeha.id), 0);
  } finally {
    await f.close();
  }
});

// --- Accounts Manager (Meera) ---

test('accounts manager can list accounts leads and not sales leads', async () => {
  const f = await startAuthFixture();
  try {
    const res = await f.request('/api/leads', { userId: USERS.meera.id });
    assert.equal(res.status, 200);
    assert.deepEqual(sortedIds(res.body), [201, 202, 203]);
    assert.ok(res.body.every((l) => l.team === 'accounts'));
  } finally {
    await f.close();
  }
});

test('accounts manager can access and add notes to accounts leads', async () => {
  const f = await startAuthFixture();
  try {
    const getRes = await f.request(`/api/leads/${f.leads.accountsNeha.id}`, { userId: USERS.meera.id });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.id, f.leads.accountsNeha.id);
    assert.equal(getRes.body.team, 'accounts');

    const noteRes = await f.request(`/api/leads/${f.leads.accountsNeha.id}/notes`, {
      method: 'POST',
      userId: USERS.meera.id,
      body: { text: 'Accounts manager review' },
    });
    assert.equal(noteRes.status, 201);
    assert.equal(f.noteCount(f.leads.accountsNeha.id), 1);

    const afterRes = await f.request(`/api/leads/${f.leads.accountsNeha.id}`, { userId: USERS.meera.id });
    assert.equal(afterRes.body.notes[0].text, 'Accounts manager review');
  } finally {
    await f.close();
  }
});

test('accounts manager cannot access a sales lead directly by ID', async () => {
  const f = await startAuthFixture();
  try {
    const res = await f.request(`/api/leads/${f.leads.salesKabir.id}`, { userId: USERS.meera.id });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Lead not found' });
  } finally {
    await f.close();
  }
});

test('accounts manager cannot add notes to a sales lead', async () => {
  const f = await startAuthFixture();
  try {
    const res = await f.request(`/api/leads/${f.leads.salesKabir.id}/notes`, {
      method: 'POST',
      userId: USERS.meera.id,
      body: { text: 'Should not be saved' },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'Lead not found' });
    assert.equal(f.noteCount(f.leads.salesKabir.id), 0);
  } finally {
    await f.close();
  }
});

// --- Sales Member (Kabir) ---

test('sales member can list only own and unassigned sales leads', async () => {
  const f = await startAuthFixture();
  try {
    const res = await f.request('/api/leads', { userId: USERS.kabir.id });
    assert.equal(res.status, 200);
    assert.deepEqual(sortedIds(res.body), [101, 103]);
    assert.ok(res.body.every((l) => l.team === 'sales' && (l.owner_id === USERS.kabir.id || l.owner_id === null)));
  } finally {
    await f.close();
  }
});

test('sales member can access and add notes to own and unassigned sales leads', async () => {
  const f = await startAuthFixture();
  try {
    for (const target of [f.leads.salesKabir, f.leads.salesUnassigned]) {
      const getRes = await f.request(`/api/leads/${target.id}`, { userId: USERS.kabir.id });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body.id, target.id);
      assert.equal(getRes.body.team, 'sales');

      const noteRes = await f.request(`/api/leads/${target.id}/notes`, {
        method: 'POST',
        userId: USERS.kabir.id,
        body: { text: `Kabir note on ${target.id}` },
      });
      assert.equal(noteRes.status, 201);
      assert.equal(f.noteCount(target.id), 1);

      const afterRes = await f.request(`/api/leads/${target.id}`, { userId: USERS.kabir.id });
      assert.equal(afterRes.body.notes[0].text, `Kabir note on ${target.id}`);
    }
  } finally {
    await f.close();
  }
});

test('sales member cannot access leads assigned to another user or another team by ID', async () => {
  const f = await startAuthFixture();
  try {
    for (const forbidden of [f.leads.salesRavi, f.leads.accountsNeha, f.leads.accountsUnassigned]) {
      const res = await f.request(`/api/leads/${forbidden.id}`, { userId: USERS.kabir.id });
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: 'Lead not found' });
    }
  } finally {
    await f.close();
  }
});

test('sales member cannot add notes to leads outside permitted scope', async () => {
  const f = await startAuthFixture();
  try {
    for (const forbidden of [f.leads.salesRavi, f.leads.accountsNeha, f.leads.accountsUnassigned]) {
      const res = await f.request(`/api/leads/${forbidden.id}/notes`, {
        method: 'POST',
        userId: USERS.kabir.id,
        body: { text: 'Unauthorized note' },
      });
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: 'Lead not found' });
      assert.equal(f.noteCount(forbidden.id), 0);
    }
  } finally {
    await f.close();
  }
});

// --- Accounts Member (Neha) ---

test('accounts member can list only own and unassigned accounts leads', async () => {
  const f = await startAuthFixture();
  try {
    const res = await f.request('/api/leads', { userId: USERS.neha.id });
    assert.equal(res.status, 200);
    assert.deepEqual(sortedIds(res.body), [201, 203]);
    assert.ok(res.body.every((l) => l.team === 'accounts' && (l.owner_id === USERS.neha.id || l.owner_id === null)));
  } finally {
    await f.close();
  }
});

test('accounts member can access and add notes to own and unassigned accounts leads', async () => {
  const f = await startAuthFixture();
  try {
    for (const target of [f.leads.accountsNeha, f.leads.accountsUnassigned]) {
      const getRes = await f.request(`/api/leads/${target.id}`, { userId: USERS.neha.id });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body.id, target.id);
      assert.equal(getRes.body.team, 'accounts');

      const noteRes = await f.request(`/api/leads/${target.id}/notes`, {
        method: 'POST',
        userId: USERS.neha.id,
        body: { text: `Neha note on ${target.id}` },
      });
      assert.equal(noteRes.status, 201);
      assert.equal(f.noteCount(target.id), 1);

      const afterRes = await f.request(`/api/leads/${target.id}`, { userId: USERS.neha.id });
      assert.equal(afterRes.body.notes[0].text, `Neha note on ${target.id}`);
    }
  } finally {
    await f.close();
  }
});

test('accounts member cannot access leads assigned to another user or another team by ID', async () => {
  const f = await startAuthFixture();
  try {
    for (const forbidden of [f.leads.accountsMeera, f.leads.salesKabir, f.leads.salesUnassigned]) {
      const res = await f.request(`/api/leads/${forbidden.id}`, { userId: USERS.neha.id });
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: 'Lead not found' });
    }
  } finally {
    await f.close();
  }
});

test('accounts member cannot add notes to leads outside permitted scope', async () => {
  const f = await startAuthFixture();
  try {
    for (const forbidden of [f.leads.accountsMeera, f.leads.salesKabir, f.leads.salesUnassigned]) {
      const res = await f.request(`/api/leads/${forbidden.id}/notes`, {
        method: 'POST',
        userId: USERS.neha.id,
        body: { text: 'Unauthorized note' },
      });
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { error: 'Lead not found' });
      assert.equal(f.noteCount(forbidden.id), 0);
    }
  } finally {
    await f.close();
  }
});

// --- Public enquiry submission idempotency (Bug 6) ---

test('first enquiry submission with submission_id returns 201 and creates one lead and one outbox email', async () => {
  const t = await startTestServer();
  try {
    const res = await t.request('/api/leads', {
      method: 'POST',
      body: {
        name: 'Priya Sharma',
        email: 'priya@mail.example',
        message: 'Need a quote',
        team: 'sales',
        submission_id: 'sub-first-001',
      },
    });
    assert.equal(res.status, 201);
    assert.equal(typeof res.body.id, 'number');
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
    const saved = t.db.prepare('SELECT id, submission_id FROM leads WHERE id = ?').get(res.body.id);
    assert.equal(saved.submission_id, 'sub-first-001');
  } finally {
    await t.close();
  }
});

test('repeating enquiry submission with same submission_id returns 200 with original lead id and no duplicate lead or email', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Priya Sharma',
      email: 'priya@mail.example',
      message: 'Need a quote',
      team: 'sales',
      submission_id: 'sub-repeat-001',
    };
    const first = await t.request('/api/leads', { method: 'POST', body: payload });
    const second = await t.request('/api/leads', { method: 'POST', body: payload });

    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('concurrent enquiry submissions with same submission_id create one lead and one outbox email with same lead id', async () => {
  const t = await startTestServer();
  try {
    const payload = {
      name: 'Arjun Patel',
      email: 'arjun@mail.example',
      message: 'Urgent enquiry',
      team: 'accounts',
      submission_id: 'sub-concurrent-001',
    };
    const [first, second] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);

    assert.deepEqual([first.status, second.status].sort((a, b) => a - b), [200, 201]);
    assert.equal(first.body.id, second.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  } finally {
    await t.close();
  }
});

test('enquiry submissions without submission_id create separate leads and separate outbox emails', async () => {
  const t = await startTestServer();
  try {
    const first = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'One', email: 'one@mail.example', message: 'First enquiry' },
    });
    const second = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'Two', email: 'two@mail.example', message: 'Second enquiry' },
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual(first.body.id, second.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  } finally {
    await t.close();
  }
});

test('enquiry submissions with different submission_ids create separate leads and emails', async () => {
  const t = await startTestServer();
  try {
    const first = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'One', email: 'one@mail.example', message: 'First', submission_id: 'sub-diff-1' },
    });
    const second = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'One', email: 'one@mail.example', message: 'First', submission_id: 'sub-diff-2' },
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual(first.body.id, second.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 2);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 2);
  } finally {
    await t.close();
  }
});

test('public enquiry validation rejects invalid payloads without creating leads or emails', async () => {
  const t = await startTestServer();
  try {
    const missingName = await t.request('/api/leads', {
      method: 'POST',
      body: { name: '   ', email: 'ok@mail.example', message: 'Hello', submission_id: 'sub-invalid-1' },
    });
    const badEmail = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'A', email: 'not-an-email', message: 'Hello', submission_id: 'sub-invalid-2' },
    });
    const missingMessage = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'A', email: 'ok@mail.example', message: '  ', submission_id: 'sub-invalid-3' },
    });

    assert.equal(missingName.status, 400);
    assert.equal(badEmail.status, 400);
    assert.equal(missingMessage.status, 400);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 0);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);
  } finally {
    await t.close();
  }
});

test('migration 004 preserves existing NULL submission_ids and enforces uniqueness on non-NULL submission_ids', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  const db = openDb(':memory:');
  try {
    const migrationsDir = fileURLToPath(new URL('../server/migrations', import.meta.url));
    for (const file of ['001_init.sql', '002_notes.sql', '003_notes_content.sql']) {
      copyFileSync(join(migrationsDir, file), join(tempDir, file));
    }
    migrate(db, tempDir);

    const insert = db.prepare('INSERT INTO leads (name, email, message, submission_id) VALUES (?, ?, ?, ?)');
    insert.run('Null One', 'n1@mail.example', 'msg 1', null);
    insert.run('Null Two', 'n2@mail.example', 'msg 2', null);
    insert.run('With ID', 'id1@mail.example', 'msg 3', 'existing-sub-1');

    const ran = migrate(db);
    assert.ok(ran.includes('004_submission_idempotency.sql'));

    // Existing rows including multiple NULL submission_ids are preserved.
    const rows = db.prepare('SELECT name, submission_id FROM leads ORDER BY id').all();
    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((r) => r.submission_id),
      [null, null, 'existing-sub-1'],
    );

    // Additional NULL submission_ids are still allowed.
    insert.run('Null Three', 'n3@mail.example', 'msg 4', null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads WHERE submission_id IS NULL').get().n, 3);

    // Duplicate non-NULL submission_id is rejected by the database unique index.
    assert.throws(
      () => insert.run('Dup', 'dup@mail.example', 'msg 5', 'existing-sub-1'),
      /UNIQUE constraint failed/i,
    );
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// --- Migration 003 legacy note content backfill (Bug 5) ---

test('legacy notes created before migration 003 retain their text in notes.content after migrating', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'lead-desk-notes-mig-'));
  const db = openDb(':memory:');
  try {
    const migrationsDir = fileURLToPath(new URL('../server/migrations', import.meta.url));
    for (const file of ['001_init.sql', '002_notes.sql']) {
      copyFileSync(join(migrationsDir, file), join(tempDir, file));
    }
    migrate(db, tempDir);

    addUser(db, { id: 1, role: 'admin', team: 'sales' });
    const leadResult = db
      .prepare('INSERT INTO leads (name, email, message) VALUES (?, ?, ?)')
      .run('Legacy Lead', 'legacy@mail.example', 'Original enquiry');
    const originalBody = 'Follow-up call scheduled for tomorrow morning.';
    const noteResult = db
      .prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)')
      .run(Number(leadResult.lastInsertRowid), 1, originalBody);

    for (const file of ['003_notes_content.sql', '004_submission_idempotency.sql']) {
      copyFileSync(join(migrationsDir, file), join(tempDir, file));
    }
    migrate(db, tempDir);

    const secondBody = 'Legacy body value';
    const existingContent = 'Updated formatted content';
    const secondNoteResult = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(Number(leadResult.lastInsertRowid), 1, secondBody, existingContent);

    copyFileSync(
      join(migrationsDir, '005_backfill_note_content.sql'),
      join(tempDir, '005_backfill_note_content.sql'),
    );
    migrate(db, tempDir);

    const note = db
      .prepare('SELECT body, content FROM notes WHERE id = ?')
      .get(Number(noteResult.lastInsertRowid));
    assert.equal(note.body, originalBody);
    assert.equal(note.content, originalBody);

    const secondNote = db
      .prepare('SELECT body, content FROM notes WHERE id = ?')
      .get(Number(secondNoteResult.lastInsertRowid));
    assert.equal(secondNote.body, secondBody);
    assert.equal(secondNote.content, existingContent);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// --- Leads list N+1 query regression (Bug 3) ---

test('GET /api/leads returns owner names and note counts without N+1 queries', async () => {
  const t = await startTestServer({ trackQueries: true });
  try {
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 4, role: 'member', team: 'sales' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (id, name, email, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insertLead.run(301, 'Lead One', 'one@mail.example', 'msg 1', 'sales', 2, '2026-12-20T10:00:00.000Z');
    insertLead.run(302, 'Lead Two', 'two@mail.example', 'msg 2', 'sales', 4, '2026-12-20T11:00:00.000Z');
    insertLead.run(303, 'Lead Three', 'three@mail.example', 'msg 3', 'sales', null, '2026-12-20T12:00:00.000Z');
    insertLead.run(304, 'Lead Four', 'four@mail.example', 'msg 4', 'sales', 4, '2026-12-20T13:00:00.000Z');

    const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');
    insertNote.run(301, 2, 'First note', 'First note');
    insertNote.run(301, 4, 'Second note', 'Second note');
    insertNote.run(303, 2, 'Note on unassigned', 'Note on unassigned');

    t.queryTracker.reset();
    const res = await t.request('/api/leads', { userId: 2 });
    const queryCount = t.queryTracker.getCount();

    assert.equal(res.status, 200);
    assert.equal(res.body.length, 4);

    const byId = new Map(res.body.map((lead) => [lead.id, lead]));
    assert.equal(byId.get(301).owner_name, 'User 2');
    assert.equal(byId.get(301).notes_count, 2);
    assert.equal(byId.get(302).owner_name, 'User 4');
    assert.equal(byId.get(302).notes_count, 0);
    assert.equal(byId.get(303).owner_name, null);
    assert.equal(byId.get(303).notes_count, 1);
    assert.equal(byId.get(304).owner_name, 'User 4');
    assert.equal(byId.get(304).notes_count, 0);

    assert.ok(
      queryCount <= 2,
      `Expected at most 2 prepared queries (auth + leads list), got ${queryCount}`,
    );
  } finally {
    await t.close();
  }
});

// --- Today's lead counter persistence across restarts/instances (Bug 2) ---

test('GET /api/stats computes leadsToday from persisted leads for the current IST day', async () => {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const now = new Date();
  const istYmd = new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const start = new Date(`${istYmd}T00:00:00.000+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const beforeStart = new Date(start.getTime() - 1);
  const duringDay = new Date(start.getTime() + 7.5 * 60 * 60 * 1000);
  const fixedClock = () => now;

  const db = openDb(':memory:');
  migrate(db);

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)',
  );
  // Outside: 1ms before IST day start (excluded)
  insertLead.run('Before Start', 'before@mail.example', 'msg', beforeStart.toISOString());
  // Inside: exact IST day start (included)
  insertLead.run('At Start', 'start@mail.example', 'msg', start.toISOString());
  // Inside: during the IST day (included)
  insertLead.run('During Day', 'during@mail.example', 'msg', duringDay.toISOString());
  // Outside: exact exclusive IST day end (excluded)
  insertLead.run('At End', 'end@mail.example', 'msg', end.toISOString());

  const app = createApp({ db, mailer: createMailer(db, { delayMs: 5 }), clock: fixedClock });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const initialRes = await fetch(`${base}/api/stats`);
    const initialBody = await initialRes.json();
    assert.equal(initialRes.status, 200);
    assert.deepEqual(initialBody, { leadsToday: 2 });

    const createRes = await fetch(`${base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'New Enquiry',
        email: 'new@mail.example',
        message: 'Hello today',
        submission_id: 'sub-stats-001',
      }),
    });
    assert.equal(createRes.status, 201);

    const afterRes = await fetch(`${base}/api/stats`);
    const afterBody = await afterRes.json();
    assert.equal(afterRes.status, 200);
    assert.deepEqual(afterBody, { leadsToday: 3 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
