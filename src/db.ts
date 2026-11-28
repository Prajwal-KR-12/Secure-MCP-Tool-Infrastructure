import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface Queryable {
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
export interface Database extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function openDatabase(url = process.env.DATABASE_URL): Promise<Database> {
  if (url) {
    const pool = new pg.Pool({ connectionString: url });
    return {
      query: (sql, params) => pool.query(sql, params),
      async transaction(fn) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn({ query: (sql, params) => client.query(sql, params) });
          await client.query('COMMIT');
          return result;
        } catch (error) { await client.query('ROLLBACK'); throw error; }
        finally { client.release(); }
      },
      close: () => pool.end()
    };
  }
  const dataDir = process.env.DATA_DIR ?? './.data/postgres';
  await mkdir(dirname(dataDir), { recursive: true });
  const db = new PGlite(dataDir);
  await db.waitReady;
  return {
    query: (sql, params) => db.query(sql, params),
    transaction: fn => db.transaction(tx => fn({ query: (sql, params) => tx.query(sql, params) })),
    close: () => db.close()
  };
}

export async function migrate(db: Database) {
  // Each statement is separate so both PostgreSQL drivers accept the migration.
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS organizations (id text PRIMARY KEY, name text NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, organization_id text NOT NULL REFERENCES organizations(id), role text NOT NULL CHECK (role IN ('analyst','operator','administrator')))`,
    `CREATE TABLE IF NOT EXISTS tokens (hash text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id), expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false)`,
    `CREATE TABLE IF NOT EXISTS accounts (id text PRIMARY KEY, organization_id text NOT NULL REFERENCES organizations(id), name text NOT NULL, email text NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS audit_events (id text PRIMARY KEY, request_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), user_id text, organization_id text, tool text, outcome text NOT NULL, reason text NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS audit_request_idx ON audit_events(request_id)`,
    `ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS sequence bigserial`,
    `CREATE UNIQUE INDEX IF NOT EXISTS accounts_org_id_idx ON accounts(organization_id,id)`,
    `CREATE TABLE IF NOT EXISTS tickets (
      id text PRIMARY KEY, organization_id text NOT NULL REFERENCES organizations(id),
      account_id text NOT NULL, title text NOT NULL, description text NOT NULL,
      status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
      created_by text NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
      FOREIGN KEY (organization_id,account_id) REFERENCES accounts(organization_id,id))`,
    `CREATE INDEX IF NOT EXISTS tickets_org_idx ON tickets(organization_id,id) WHERE deleted_at IS NULL`,
    `CREATE TABLE IF NOT EXISTS idempotency_records (
      organization_id text NOT NULL REFERENCES organizations(id), user_id text NOT NULL REFERENCES users(id),
      tool text NOT NULL, key text NOT NULL, input_hash text NOT NULL, result jsonb,
      PRIMARY KEY (organization_id,user_id,tool,key))`,
    `CREATE TABLE IF NOT EXISTS browser_sessions (
      hash text PRIMARY KEY, token_hash text NOT NULL REFERENCES tokens(hash) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL DEFAULT now() + interval '8 hours')`,
    `CREATE INDEX IF NOT EXISTS audit_org_time_idx ON audit_events(organization_id,created_at,id)`
  ]) await db.query(sql);
}
