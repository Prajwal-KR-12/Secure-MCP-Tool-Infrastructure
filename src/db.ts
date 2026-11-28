import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface Database {
  query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  close(): Promise<void>;
}

export async function openDatabase(url = process.env.DATABASE_URL): Promise<Database> {
  if (url) {
    const pool = new pg.Pool({ connectionString: url });
    return { query: (sql, params) => pool.query(sql, params), close: () => pool.end() };
  }
  const dataDir = process.env.DATA_DIR ?? './.data/postgres';
  await mkdir(dirname(dataDir), { recursive: true });
  const db = new PGlite(dataDir);
  await db.waitReady;
  return { query: (sql, params) => db.query(sql, params), close: () => db.close() };
}

export async function migrate(db: Database) {
  // Each statement is separate so both PostgreSQL drivers accept the migration.
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS organizations (id text PRIMARY KEY, name text NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, organization_id text NOT NULL REFERENCES organizations(id), role text NOT NULL CHECK (role IN ('analyst','operator','administrator')))`,
    `CREATE TABLE IF NOT EXISTS tokens (hash text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id), expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false)`,
    `CREATE TABLE IF NOT EXISTS accounts (id text PRIMARY KEY, organization_id text NOT NULL REFERENCES organizations(id), name text NOT NULL, email text NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS audit_events (id text PRIMARY KEY, request_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), user_id text, organization_id text, tool text, outcome text NOT NULL, reason text NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS audit_request_idx ON audit_events(request_id)`
  ]) await db.query(sql);
}
