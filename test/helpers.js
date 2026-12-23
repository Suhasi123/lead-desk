import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

function createQueryTracker(db) {
  const queries = [];
  const wrappedDb = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          const stmt = target.prepare(sql);
          return new Proxy(stmt, {
            get(stmtTarget, stmtProp) {
              const value = stmtTarget[stmtProp];
              if (stmtProp === 'get' || stmtProp === 'all' || stmtProp === 'run') {
                return (...args) => {
                  queries.push(sql);
                  return value.apply(stmtTarget, args);
                };
              }
              return typeof value === 'function' ? value.bind(stmtTarget) : value;
            },
          });
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    db: wrappedDb,
    queries,
    getCount: () => queries.length,
    reset: () => {
      queries.length = 0;
    },
  };
}

// Starts the API on a random port with a fresh in-memory database.
export async function startTestServer({ clock, trackQueries = false } = {}) {
  const db = openDb(':memory:');
  migrate(db);
  const tracker = trackQueries ? createQueryTracker(db) : null;
  const app = createApp({ db: tracker ? tracker.db : db, mailer: createMailer(db, { delayMs: 5 }), clock });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function request(path, { method = 'GET', body, userId } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(userId ? { 'x-user-id': String(userId) } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  return {
    db,
    request,
    close: () => new Promise((r) => server.close(r)),
    ...(tracker ? { queryTracker: { queries: tracker.queries, getCount: tracker.getCount, reset: tracker.reset } } : {}),
  };
}

export function addUser(db, { id, role, team }) {
  db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)').run(
    id,
    `User ${id}`,
    `user${id}@test.example`,
    role,
    team,
  );
}
