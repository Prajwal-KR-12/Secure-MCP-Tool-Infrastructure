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

const engine = new PGlite();
let failAudit = false;
let accountQueries = 0;
const db: Database = {
  async query(sql, params) {
    if (sql.includes('SELECT id, name, email')) accountQueries++;
    if (failAudit && sql.includes('INSERT INTO audit_events')) throw new Error('simulated audit outage');
    return engine.query(sql, params);
  },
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
    assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['get_account']);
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
  const deletion = await request({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'delete_ticket', arguments: {} } });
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
