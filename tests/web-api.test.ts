import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Server } from 'node:http';
import { createApp } from '../src/app.js';
import { migrate, type Database } from '../src/db.js';
import { seed } from '../scripts/seed.js';
import { hashToken } from '../src/security.js';

const engine = new PGlite();
let failSuccessAudit = false;
const db: Database = {
  query: (sql, params) => engine.query(sql, params),
  transaction: fn => engine.transaction(tx => fn({
    query(sql, params) {
      if (failSuccessAudit && sql.includes('INSERT INTO audit_events') && params?.[5] === 'succeeded') throw new Error('audit outage');
      return tx.query(sql, params);
    }
  })), close: () => engine.close()
};
let server: Server;
let base: string;
let tokens: Record<string, string>;
type Session = { cookie: string; csrf: string };
const sessions: Record<string, Session> = {};
before(async () => {
  await migrate(db); tokens = await seed(db);
  server = createApp(db).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}`;
});
after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve())); await db.close();
});
async function login(role: string) {
  const response = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ token: tokens[role] }) });
  assert.equal(response.status, 200);
  const body = await response.json();
  const cookie = response.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/); assert.match(cookie, /Path=\/api/);
  assert(!JSON.stringify(body).includes(tokens[role]));
  return { cookie: cookie.split(';')[0], csrf: body.csrfToken };
}
async function call(path: string, session?: Session, body?: unknown, extra: Record<string, string> = {}) {
  const response = await fetch(`${base}/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}), 'Content-Type': 'application/json', ...extra },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json(), requestId: response.headers.get('x-request-id') };
}

test('login establishes HttpOnly sessions without exposing tokens; invalid login and session fail', async () => {
  for (const role of ['alpha_analyst', 'alpha_operator', 'alpha_administrator', 'beta_administrator']) sessions[role] = await login(role);
  const current = await call('/session', sessions.alpha_operator);
  assert.equal(current.body.identity.role, 'operator');
  assert.equal(current.body.identity.organization_id, 'alpha');
  assert.equal((await call('/session')).status, 401);
  assert.equal((await call('/login', undefined, { token: 'invalid' })).status, 401);
  assert.equal((await call('/login', undefined, { token: tokens.alpha, role: 'administrator' })).status, 401);
  const rows = (await db.query('SELECT * FROM browser_sessions')).rows;
  assert(!JSON.stringify(rows).includes(sessions.alpha_operator.cookie.split('=')[1]));
});

test('same-origin requests work; cross-origin login, actions, and missing CSRF fail', async () => {
  const args = { accountId: 'acct_alpha', title: 'Issue', description: 'Test', idempotencyKey: 'csrf' };
  assert.equal((await call('/login', undefined, { token: tokens.alpha_operator }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('/tools/create_ticket', sessions.alpha_operator, args, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('/tools/create_ticket', { ...sessions.alpha_operator, csrf: '' }, args)).status, 403);
  assert.equal((await call('/logout', { ...sessions.alpha_operator, csrf: 'wrong' }, {})).status, 403);
  assert.equal((await call('/tools/create_ticket', sessions.alpha_operator, args, { Origin: base })).status, 200);
});

test('web roles enforce ticket create/update/delete with immutable organization ownership', async () => {
  const args = { accountId: 'acct_alpha', title: 'Web login issue', description: 'Cannot log in', idempotencyKey: 'web-create' };
  const denied = await call('/tools/create_ticket', sessions.alpha_analyst, args);
  assert.equal(denied.status, 403);
  const created = await call('/tools/create_ticket', sessions.alpha_operator, args);
  assert.equal(created.status, 200);
  const ticket = created.body.ticket;
  assert.equal(ticket.createdBy, 'alpha_operator');
  assert.deepEqual((await call('/tools/create_ticket', sessions.alpha_operator, args)).body, created.body);
  for (const role of ['alpha_analyst', 'alpha_operator']) {
    assert.equal((await call('/tools/delete_ticket', sessions[role], { ticketId: ticket.id, idempotencyKey: 'delete' })).status, 403);
  }
  assert.equal((await call('/tools/update_ticket', sessions.alpha_analyst, { ticketId: ticket.id, status: 'resolved', idempotencyKey: 'update' })).status, 403);
  assert.equal((await call('/tools/update_ticket', sessions.alpha_operator, { ticketId: ticket.id, status: 'resolved', idempotencyKey: 'update' })).body.ticket.status, 'resolved');
  assert.equal((await call('/tools/update_ticket', sessions.alpha_operator, { ticketId: ticket.id, organizationId: 'beta', idempotencyKey: 'ownership' })).status, 400);
  assert.equal((await call('/tools/delete_ticket', sessions.alpha_administrator, { ticketId: ticket.id, idempotencyKey: 'delete' })).status, 200);
  assert.equal((await call('/tools/get_ticket', sessions.alpha_operator, { ticketId: ticket.id })).status, 404);
  const events = (await db.query('SELECT * FROM audit_events WHERE request_id=$1', [created.requestId])).rows;
  assert.deepEqual(events.map(e => e.outcome).sort(), ['authorized', 'received', 'succeeded']);
  assert(events.some(e => e.reason === 'web'));
});

test('cross-organization website operations and customer lists never expose beta to alpha', async () => {
  const admin = sessions.alpha_administrator;
  const accounts = await call('/accounts', admin);
  assert.deepEqual(accounts.body.accounts.map((a: { id: string }) => a.id), ['acct_alpha']);
  for (const [name, args] of [
    ['get_account', { accountId: 'acct_beta' }],
    ['get_ticket', { ticketId: 'ticket_beta_sample' }],
    ['create_ticket', { accountId: 'acct_beta', title: 'Foreign', description: 'Test', idempotencyKey: 'foreign' }],
    ['update_ticket', { ticketId: 'ticket_beta_sample', title: 'Foreign', idempotencyKey: 'foreign' }],
    ['delete_ticket', { ticketId: 'ticket_beta_sample', idempotencyKey: 'foreign' }]
  ] as const) assert.equal((await call(`/tools/${name}`, admin, args)).status, 404);
  assert.equal((await db.query('SELECT title,deleted_at FROM tickets WHERE id=$1', ['ticket_beta_sample'])).rows[0].title, 'Cannot log in');
});

test('audit list, filters, pagination, and request inspection are administrator-only and organization-scoped', async () => {
  for (const role of ['alpha_analyst', 'alpha_operator']) assert.equal((await call('/audit', sessions[role])).status, 403);
  const beta = await call('/tools/get_ticket', sessions.beta_administrator, { ticketId: 'ticket_beta_sample' });
  assert.equal((await call(`/audit/${beta.requestId}`, sessions.alpha_administrator)).status, 404);
  assert.equal((await call(`/audit/${beta.requestId}`, sessions.beta_administrator)).status, 200);
  const own = await call('/tools/get_ticket', sessions.alpha_operator, { ticketId: 'ticket_alpha_sample' });
  const inspected = await call(`/audit/${own.requestId}`, sessions.alpha_administrator);
  assert.equal(inspected.status, 200);
  assert.deepEqual(inspected.body.events.map((event: { outcome: string }) => event.outcome), ['received', 'authorized', 'succeeded']);
  assert(inspected.body.events.every((e: { user_id: string }) => e.user_id.startsWith('alpha_')));
  const filtered = await call('/audit?tool=create_ticket&outcome=rejected', sessions.alpha_administrator);
  assert(filtered.body.events.length > 0);
  assert(filtered.body.events.every((e: { tool: string; outcome: string }) => e.tool === 'create_ticket' && e.outcome === 'rejected'));
  assert.equal((await call('/audit?cursor=bad', sessions.alpha_administrator)).status, 400);
  // Insert closely spaced events to exercise PostgreSQL microsecond cursor precision.
  await db.query(`INSERT INTO audit_events(id,request_id,created_at,user_id,organization_id,tool,outcome,reason)
    SELECT gen_random_uuid()::text, gen_random_uuid()::text, '2025-01-01T00:00:00Z'::timestamptz + i * interval '1 microsecond',
      'alpha_operator','alpha','pagination_test','succeeded','ok' FROM generate_series(1,75) AS i`);
  const first = await call('/audit?tool=pagination_test', sessions.alpha_administrator);
  const second = await call(`/audit?tool=pagination_test&cursor=${first.body.nextCursor}`, sessions.alpha_administrator);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const ids = [...first.body.events, ...second.body.events].map((e: { id: string }) => e.id);
  assert.equal(ids.length, 75); assert.equal(new Set(ids).size, 75); assert.equal(second.body.nextCursor, null);
});

test('web writes roll back if success auditing fails', async () => {
  const count = (await db.query('SELECT count(*)::int AS count FROM tickets')).rows[0].count;
  failSuccessAudit = true;
  try {
    const result = await call('/tools/create_ticket', sessions.alpha_operator, { accountId: 'acct_alpha', title: 'Rollback', description: 'Test', idempotencyKey: 'web-rollback' });
    assert.equal(result.status, 503);
  } finally { failSuccessAudit = false; }
  assert.equal((await db.query('SELECT count(*)::int AS count FROM tickets')).rows[0].count, count);
});

test('logout, session expiry, and token revocation prevent further website access', async () => {
  const logout = await login('alpha_operator');
  assert.equal((await call('/logout', logout, {})).status, 200);
  assert.equal((await call('/session', logout)).status, 401);
  const expiring = await login('alpha_operator');
  await db.query("UPDATE browser_sessions SET expires_at=now()-interval '1 second' WHERE hash=$1", [hashToken(expiring.cookie.split('=')[1])]);
  assert.equal((await call('/session', expiring)).status, 401);
  await db.query('UPDATE tokens SET revoked=true WHERE hash=$1', [hashToken(tokens.alpha_operator)]);
  assert.equal((await call('/session', sessions.alpha_operator)).status, 401);
  assert.equal((await call('/login', undefined, { token: tokens.alpha_operator })).status, 401);
});
