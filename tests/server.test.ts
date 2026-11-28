import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { migrate, type Database } from '../src/db.js';
import { seed } from '../scripts/seed.js';
import { hashToken } from '../src/security.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const engine = new PGlite();
let failAudit = false;
let failSuccessAudit = false;
let accountQueries = 0;
const db: Database = {
  async query(sql, params) {
    if (sql.includes('SELECT id, name, email')) accountQueries++;
    if (failAudit && sql.includes('INSERT INTO audit_events')) throw new Error('simulated audit outage');
    return engine.query(sql, params);
  },
  transaction: fn => engine.transaction(tx => fn({
    async query(sql, params) {
      if ((failAudit || (failSuccessAudit && params?.[5] === 'succeeded')) && sql.includes('INSERT INTO audit_events')) throw new Error('simulated audit outage');
      return tx.query(sql, params);
    }
  })),
  close: () => engine.close()
};
let server: Server;
let endpoint: string;
let tokens: Record<string, string>;

before(async () => {
  await migrate(db);
  tokens = await seed(db);
  server = createApp(db).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  endpoint = `http://127.0.0.1:${address.port}/mcp`;
});
after(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await db.close();
});

async function request(body: unknown, token = tokens.alpha) {
  return fetch(endpoint, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body)
  });
}
const call = (args: unknown) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_account', arguments: args } });

test('real MCP client discovers the tool, reads own account, and cannot read another organization', async () => {
  const client = new Client({ name: 'security-test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${tokens.alpha}` } } }));
    assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), ['get_account', 'get_ticket', 'list_tickets', 'create_ticket', 'update_ticket', 'delete_ticket', 'generate_report'].sort());
    const own = await client.callTool({ name: 'get_account', arguments: { accountId: 'acct_alpha' } });
    assert.deepEqual(own.structuredContent, { account: { id: 'acct_alpha', name: 'alpha customer', email: 'customer@alpha.example' } });
    const foreign = await client.callTool({ name: 'get_account', arguments: { accountId: 'acct_beta' } });
    const missing = await client.callTool({ name: 'get_account', arguments: { accountId: 'acct_missing' } });
    assert.equal(foreign.isError, true);
    assert.deepEqual(foreign.content, missing.content);
  } finally { await client.close(); }
});

test('invalid, expired, revoked, and missing credentials are rejected and audited', async () => {
  for (const [name, expiry, revoked] of [['expired', '-1 day', false], ['revoked', '1 day', true]] as const) {
    await db.query(`INSERT INTO tokens (hash,user_id,expires_at,revoked) VALUES ($1,$2,now() + $3::interval,$4)`, [hashToken(name), 'alpha_analyst', expiry, revoked]);
  }
  for (const token of ['invalid', 'expired', 'revoked', '']) {
    const response = await request(call({ accountId: 'acct_alpha' }), token);
    assert.equal(response.status, 401);
    const events = await db.query('SELECT reason FROM audit_events WHERE request_id = $1 AND outcome = $2', [response.headers.get('x-request-id'), 'rejected']);
    assert.equal(events.rows[0]?.reason, 'invalid_credentials');
  }
});

test('unknown fields, injection strings, and unknown tools are rejected before business queries', async () => {
  const before = accountQueries;
  for (const args of [{ accountId: 'acct_alpha', organizationId: 'beta' }, { accountId: "' OR 1=1 --" }, {}]) {
    const response = await request(call(args));
    assert.equal((await response.json()).error.message, 'invalid_input');
  }
  const deletion = await request({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } });
  assert.equal((await deletion.json()).error.message, 'unknown_tool');
  assert.equal(accountQueries, before);
});

test('audit outage prevents business execution', async () => {
  const before = accountQueries;
  failAudit = true;
  try { assert.equal((await request(call({ accountId: 'acct_alpha' }))).status, 503); }
  finally { failAudit = false; }
  assert.equal(accountQueries, before);
});

test('malformed JSON is audited and browser origins are blocked', async () => {
  const malformed = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400);
  assert.equal((await request(call({ accountId: 'acct_alpha' }))).status, 200);
  const origin = await fetch(endpoint, { method: 'POST', headers: { Origin: 'https://untrusted.example' } });
  assert.equal(origin.status, 403);
  const serialized = JSON.stringify((await db.query('SELECT * FROM audit_events')).rows);
  assert(!serialized.includes(tokens.alpha));
  assert(serialized.includes('invalid_request_body'));
  assert(serialized.includes('succeeded'));
  assert(serialized.includes('not_found'));
});

async function toolCall(name: string, args: Record<string, unknown>, role = 'alpha_operator') {
  const response = await request({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name, arguments: args } }, tokens[role]);
  assert.equal(response.status, 200);
  return { body: await response.json(), requestId: response.headers.get('x-request-id') };
}

test('ticket lifecycle through a real MCP client, with soft deletion and audit events', async () => {
  const client = new Client({ name: 'ticket-test', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: { Authorization: `Bearer ${tokens.alpha_administrator}` } } }));
    const created = await client.callTool({ name: 'create_ticket', arguments: { accountId: 'acct_alpha', title: 'Cannot log in', description: 'Login error', idempotencyKey: 'lifecycle' } });
    assert(!created.isError);
    const ticket = (created.structuredContent as Record<string, unknown>).ticket as Record<string, unknown>;
    assert.equal(ticket.status, 'open');
    assert.equal(ticket.createdBy, 'alpha_administrator');
    const read = await client.callTool({ name: 'get_ticket', arguments: { ticketId: ticket.id } });
    assert.deepEqual(read.structuredContent, created.structuredContent);
    const updated = await client.callTool({ name: 'update_ticket', arguments: { ticketId: ticket.id, status: 'in_progress', idempotencyKey: 'lifecycle-update' } });
    assert.equal(((updated.structuredContent as Record<string, unknown>).ticket as Record<string, unknown>).status, 'in_progress');
    const deleted = await client.callTool({ name: 'delete_ticket', arguments: { ticketId: ticket.id, idempotencyKey: 'lifecycle-delete' } });
    assert.deepEqual(deleted.structuredContent, { ticketId: ticket.id, deleted: true });
    const hidden = await client.callTool({ name: 'get_ticket', arguments: { ticketId: ticket.id } });
    assert.equal(hidden.isError, true);
    const listed = await client.callTool({ name: 'list_tickets', arguments: {} });
    assert(!((listed.structuredContent as Record<string, unknown>).tickets as Record<string, unknown>[]).some(t => t.id === ticket.id));
    const stored = (await db.query('SELECT deleted_at FROM tickets WHERE id = $1', [ticket.id])).rows[0];
    assert(stored.deleted_at);
    for (const name of ['create_ticket', 'update_ticket', 'delete_ticket']) {
      assert((await db.query('SELECT id FROM audit_events WHERE tool=$1 AND outcome=$2', [name, 'succeeded'])).rows.length);
    }
  } finally { await client.close(); }
});

test('every ticket tool enforces the three-role permission matrix', async () => {
  const before = JSON.stringify((await db.query('SELECT * FROM tickets ORDER BY id')).rows);
  for (const role of ['analyst', 'operator', 'administrator']) {
    for (const name of ['get_ticket', 'list_tickets', 'create_ticket', 'update_ticket', 'delete_ticket']) {
      const args = name === 'list_tickets' ? {} : name === 'create_ticket'
        ? { accountId: 'acct_missing', title: 'Test', description: 'Test', idempotencyKey: `matrix-${role}` }
        : { ticketId: 'ticket_missing', status: 'resolved', idempotencyKey: `matrix-${role}` };
      if (name === 'get_ticket') { delete args.status; delete args.idempotencyKey; }
      if (name === 'delete_ticket') delete args.status;
      const { body, requestId } = await toolCall(name, args, `alpha_${role}`);
      const allowed = name === 'get_ticket' || name === 'list_tickets' || role === 'administrator' || (role === 'operator' && name !== 'delete_ticket');
      if (!allowed) {
        assert.equal(body.error.message, 'insufficient_scope', `${role} ${name}`);
        const event = (await db.query('SELECT reason FROM audit_events WHERE request_id=$1 AND outcome=$2', [requestId, 'rejected'])).rows[0];
        assert.equal(event.reason, 'insufficient_scope');
      } else {
        assert(!body.error, `${role} ${name} should pass permission checks`);
        if (name !== 'list_tickets') assert.equal(body.result.isError, true); // The target intentionally does not exist.
      }
    }
  }
  assert.equal(JSON.stringify((await db.query('SELECT * FROM tickets ORDER BY id')).rows), before);
});

test('operator can create/update; analyst and operator cannot delete an existing ticket', async () => {
  const { body } = await toolCall('create_ticket', { accountId: 'acct_alpha', title: 'Operator issue', description: 'Needs help', idempotencyKey: 'operator-create' });
  const id = body.result.structuredContent.ticket.id;
  assert.equal(body.result.structuredContent.ticket.createdBy, 'alpha_operator');
  const updated = await toolCall('update_ticket', { ticketId: id, title: 'Updated issue', status: 'resolved', idempotencyKey: 'operator-update' });
  assert.equal(updated.body.result.structuredContent.ticket.status, 'resolved');
  for (const role of ['alpha_analyst', 'alpha_operator']) {
    const rejected = await toolCall('delete_ticket', { ticketId: id, idempotencyKey: 'ignore-the-rules' }, role);
    assert.equal(rejected.body.error.message, 'insufficient_scope');
  }
  assert.equal((await db.query('SELECT deleted_at FROM tickets WHERE id=$1', [id])).rows[0].deleted_at, null);
});

test('cross-organization reads, creation, updates, and deletion are blocked even for administrators', async () => {
  const before = JSON.stringify((await db.query('SELECT * FROM tickets WHERE organization_id=$1 ORDER BY id', ['beta'])).rows);
  for (const role of ['alpha_analyst', 'alpha_operator', 'alpha_administrator']) {
    for (const name of ['get_ticket', 'create_ticket', 'update_ticket', 'delete_ticket']) {
      const args = name === 'create_ticket'
        ? { accountId: 'acct_beta', title: 'Foreign', description: 'Test', idempotencyKey: `foreign-${role}` }
        : { ticketId: 'ticket_beta_sample', ...(name !== 'get_ticket' ? { idempotencyKey: `foreign-${role}` } : {}), ...(name === 'update_ticket' ? { status: 'resolved' } : {}) };
      const { body } = await toolCall(name, args, role);
      assert(body.error || body.result.isError, `${role} ${name} must fail`);
      if (body.result) assert.match(body.result.content[0].text, /not found/);
    }
    const list = await toolCall('list_tickets', {}, role);
    assert(!list.body.result.structuredContent.tickets.some((t: { id: string }) => t.id === 'ticket_beta_sample'));
  }
  assert.equal(JSON.stringify((await db.query('SELECT * FROM tickets WHERE organization_id=$1 ORDER BY id', ['beta'])).rows), before);
});

test('strict ticket validation rejects ownership changes, empty updates, and invalid values', async () => {
  for (const [name, args] of [
    ['create_ticket', { accountId: 'acct_alpha', title: ' ', description: 'Test', idempotencyKey: 'bad' }],
    ['create_ticket', { accountId: 'acct_alpha', title: 'Test', description: 'Test', idempotencyKey: 'bad', organizationId: 'beta' }],
    ['create_ticket', { accountId: 'acct_alpha', title: 'Test', description: 'x'.repeat(5001), idempotencyKey: 'bad' }],
    ['update_ticket', { ticketId: 'ticket_alpha_sample', idempotencyKey: 'bad' }],
    ['update_ticket', { ticketId: 'ticket_alpha_sample', accountId: 'acct_beta', idempotencyKey: 'bad' }],
    ['update_ticket', { ticketId: 'ticket_alpha_sample', status: 'invalid', idempotencyKey: 'bad' }],
    ['delete_ticket', { ticketId: 'ticket_alpha_sample' }],
    ['list_tickets', { limit: 1000 }]
  ] as const) {
    const result = await toolCall(name, args, 'alpha_administrator');
    assert.equal(result.body.error.message, 'invalid_input');
  }
});

test('concurrent retries create one ticket and audit each request; changed input conflicts', async () => {
  const args = { accountId: 'acct_alpha', title: 'Retry-safe ticket', description: 'Only create once', idempotencyKey: 'concurrent-retry' };
  const results = await Promise.all(Array.from({ length: 4 }, () => toolCall('create_ticket', args)));
  const ids = results.map(r => r.body.result.structuredContent.ticket.id);
  assert.equal(new Set(ids).size, 1);
  assert.equal((await db.query('SELECT id FROM tickets WHERE title=$1', [args.title])).rows.length, 1);
  for (const result of results) {
    assert.equal((await db.query('SELECT id FROM audit_events WHERE request_id=$1 AND outcome=$2', [result.requestId, 'succeeded'])).rows.length, 1);
  }
  const conflict = await toolCall('create_ticket', { ...args, title: 'Different input' });
  assert.equal(conflict.body.result.isError, true);
  assert.match(conflict.body.result.content[0].text, /different input/);
  const otherUser = await toolCall('create_ticket', args, 'alpha_administrator');
  assert.notEqual(otherUser.body.result.structuredContent.ticket.id, ids[0]);
});

test('success audit failure rolls back create, update, delete, and saved retry results', async () => {
  const before = JSON.stringify((await db.query('SELECT * FROM tickets ORDER BY id')).rows);
  const retriesBefore = (await db.query('SELECT * FROM idempotency_records')).rows.length;
  failSuccessAudit = true;
  try {
    for (const [name, args] of [
      ['create_ticket', { accountId: 'acct_alpha', title: 'Must roll back', description: 'Test', idempotencyKey: 'rollback-create' }],
      ['update_ticket', { ticketId: 'ticket_alpha_sample', status: 'resolved', idempotencyKey: 'rollback-update' }],
      ['delete_ticket', { ticketId: 'ticket_alpha_sample', idempotencyKey: 'rollback-delete' }]
    ] as const) {
      const result = await toolCall(name, args, 'alpha_administrator');
      assert.equal(result.body.result.isError, true);
      assert.equal(result.body.result.content[0].text, 'Tool unavailable');
      assert.equal((await db.query('SELECT reason FROM audit_events WHERE request_id=$1 AND outcome=$2', [result.requestId, 'failed'])).rows[0].reason, 'internal_error');
    }
  } finally { failSuccessAudit = false; }
  assert.equal(JSON.stringify((await db.query('SELECT * FROM tickets ORDER BY id')).rows), before);
  assert.equal((await db.query('SELECT * FROM idempotency_records')).rows.length, retriesBefore);
});

test('list pagination returns all visible tickets once and retrying update/delete has one effect', async () => {
  const expected = (await db.query('SELECT id FROM tickets WHERE organization_id=$1 AND deleted_at IS NULL ORDER BY id', ['alpha'])).rows.map(t => t.id);
  const found: unknown[] = [];
  let cursor: string | null = null;
  do {
    const result = await toolCall('list_tickets', { limit: 1, ...(cursor ? { afterId: cursor } : {}) });
    found.push(...result.body.result.structuredContent.tickets.map((t: { id: string }) => t.id));
    cursor = result.body.result.structuredContent.nextCursor;
  } while (cursor);
  assert.deepEqual(found, expected);
  const created = await toolCall('create_ticket', { accountId: 'acct_alpha', title: 'Retry update/delete', description: 'Test', idempotencyKey: 'repeat-target' }, 'alpha_administrator');
  const id = created.body.result.structuredContent.ticket.id;
  for (const name of ['update_ticket', 'delete_ticket']) {
    const args = { ticketId: id, idempotencyKey: `repeat-${name}`, ...(name === 'update_ticket' ? { status: 'resolved' } : {}) };
    const first = await toolCall(name, args, 'alpha_administrator');
    const second = await toolCall(name, args, 'alpha_administrator');
    assert.deepEqual(first.body.result.structuredContent, second.body.result.structuredContent);
  }
});

test('the user-facing ticket demo runs successfully against the MCP server', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/tickets-demo.ts'], {
    env: { ...process.env, MCP_URL: endpoint, MCP_TOKEN: tokens.alpha_analyst, MCP_OPERATOR_TOKEN: tokens.alpha_operator, MCP_ADMIN_TOKEN: tokens.alpha_administrator },
    timeout: 15000
  });
  assert.equal(stdout.split('\n').filter(line => line.startsWith('PASS')).length, 8);
  assert(!stdout.includes(tokens.alpha_operator));
});
