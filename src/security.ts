import { createHash, randomUUID } from 'node:crypto';
import type { Database, Queryable } from './db.js';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export type Identity = { user_id: string; organization_id: string; role: string };

export async function authenticate(db: Database, header?: string): Promise<Identity | undefined> {
  const match = /^Bearer ([^\s]+)$/i.exec(header ?? '');
  if (!match || match[1].length > 512) return;
  const result = await db.query<Identity>(
    `SELECT u.id AS user_id, u.organization_id, u.role FROM tokens t JOIN users u ON u.id = t.user_id
     WHERE t.hash = $1 AND NOT t.revoked AND t.expires_at > now()`, [hashToken(match[1])]);
  return result.rows[0];
}

export async function audit(db: Queryable, requestId: string, identity: Identity | undefined, tool: string | null, outcome: string, reason: string) {
  await db.query(`INSERT INTO audit_events (id, request_id, user_id, organization_id, tool, outcome, reason)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,
  [randomUUID(), requestId, identity?.user_id ?? null, identity?.organization_id ?? null, tool, outcome, reason]);
}

const scopesByRole: Record<string, readonly string[]> = {
  analyst: ['accounts:read', 'tickets:read', 'reports:read'],
  operator: ['accounts:read', 'tickets:read', 'tickets:create', 'tickets:update', 'reports:read'],
  administrator: ['accounts:read', 'tickets:read', 'tickets:create', 'tickets:update', 'tickets:delete', 'reports:read']
};
export const hasScope = (identity: Identity, scope: string) => scopesByRole[identity.role]?.includes(scope) ?? false;
