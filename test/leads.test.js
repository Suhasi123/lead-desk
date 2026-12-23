import { test } from 'node:test';
import assert from 'node:assert/strict';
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
