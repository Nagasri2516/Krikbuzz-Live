// One small database interface, two drivers:
//   SQLite (default, zero setup) and PostgreSQL (set DATABASE_URL; required for multiple hosts).
// SQL is written with `?` placeholders. `locked()` runs a function as the only writer of match
// state, so sequence numbers and prediction locking cannot race.
import { DatabaseSync } from 'node:sqlite';

const LOCK_ID = 747474;

const schema = pg => `
CREATE TABLE IF NOT EXISTS users(id ${pg ? 'SERIAL' : 'INTEGER'} PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'fan');
CREATE TABLE IF NOT EXISTS balls(match_id TEXT, seq INTEGER, cycle INTEGER NOT NULL, innings INTEGER, over INTEGER, delivery INTEGER, runs INTEGER, extras INTEGER, extra_type TEXT, legal INTEGER, wicket INTEGER, wicket_kind TEXT, out_batter TEXT, batter TEXT, non_striker TEXT, bowler TEXT, commentary TEXT, PRIMARY KEY(match_id, seq));
CREATE INDEX IF NOT EXISTS balls_innings ON balls(match_id, cycle, innings, seq);
CREATE TABLE IF NOT EXISTS predictions(id ${pg ? 'SERIAL' : 'INTEGER'} PRIMARY KEY, user_id INTEGER NOT NULL, match_id TEXT NOT NULL, cycle INTEGER NOT NULL, innings INTEGER NOT NULL, over INTEGER NOT NULL, bucket TEXT NOT NULL, points INTEGER, UNIQUE(user_id, match_id, cycle, innings, over));
CREATE TABLE IF NOT EXISTS chat(id ${pg ? 'SERIAL' : 'INTEGER'} PRIMARY KEY, user_id INTEGER NOT NULL, match_id TEXT NOT NULL, text TEXT NOT NULL, created_at ${pg ? 'BIGINT' : 'INTEGER'} NOT NULL);
CREATE TABLE IF NOT EXISTS innings_summary(cycle INTEGER, innings INTEGER, summary TEXT, PRIMARY KEY(cycle, innings));
CREATE TABLE IF NOT EXISTS push_subscriptions(endpoint TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

function queue() {
  let tail = Promise.resolve();
  return fn => {
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  };
}

function sqliteStore(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
  db.exec(schema(false));
  // Upgrade a database created by an earlier version of this project.
  for (const column of ['extra_type TEXT', 'wicket_kind TEXT', 'out_batter TEXT', 'non_striker TEXT']) {
    try { db.exec(`ALTER TABLE balls ADD COLUMN ${column}`); } catch { /* already there */ }
  }
  const api = {
    kind: 'sqlite',
    all: async (sql, args = []) => db.prepare(sql).all(...args),
    get: async (sql, args = []) => db.prepare(sql).get(...args),
    run: async (sql, args = []) => ({ changes: db.prepare(sql).run(...args).changes }),
    close: async () => db.close(),
  };
  const serial = queue();
  api.locked = fn => serial(async () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = await fn(api);
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  });
  return api;
}

async function postgresStore(url) {
  const { default: pg } = await import('pg');
  pg.types.setTypeParser(20, Number); // BIGINT and COUNT(*) as numbers
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL_SIZE) || 10 });
  pool.on('error', e => console.error('Postgres', e.message));
  const convert = sql => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };
  const bind = client => ({
    kind: 'postgres',
    all: async (sql, args = []) => (await client.query(convert(sql), args)).rows,
    get: async (sql, args = []) => (await client.query(convert(sql), args)).rows[0],
    run: async (sql, args = []) => ({ changes: (await client.query(convert(sql), args)).rowCount }),
  });
  const setup = await pool.connect();
  try {
    await setup.query('BEGIN');
    await setup.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]); // two instances may boot together
    await setup.query(schema(true));
    await setup.query('COMMIT');
  } finally { setup.release(); }

  const serial = queue();
  return {
    ...bind(pool),
    locked: fn => serial(async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
        const out = await fn(bind(client));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally { client.release(); }
    }),
    close: () => pool.end(),
  };
}

export async function openStore({ databaseUrl, dbPath }) {
  return databaseUrl ? postgresStore(databaseUrl) : sqliteStore(dbPath);
}
