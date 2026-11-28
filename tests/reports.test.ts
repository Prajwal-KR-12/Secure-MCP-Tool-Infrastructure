import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { migrate, type Database } from '../src/db.js';
import { seed } from '../scripts/seed.js';
import { connectMcp } from '../src/ai-client.js';
import { hashToken } from '../src/security.js';
import { authorizeTool } from '../src/tools.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const engine = new PGlite();
let failAudit = false;
let reportQueries = 0;
const db: Database = {
  async query(sql, params) {
    if (sql.includes('count(*) FILTER')) reportQueries++;
    if (failAudit && sql.includes('INSERT INTO audit_events')) throw new Error('Audit unavailable');
    return engine.query(sql, params);
  },
  transaction: fn => engine.transaction(tx => fn({ query: (sql, params) => tx.query(sql, params) })),
  close: () => engine.close()
};
let server: Server;
let base: string;
let tokens: Record<string, string>;
const expected = { report: { reportType: 'ticket_status', organizationId: 'alpha', totalTickets: 3, byStatus: { open: 1, in_progress: 1, resolved: 1 } } };
before(async () => {
  await migrate(db); tokens = await seed(db);
  for (const [id, org, status, deleted] of [
    ['ticket_alpha_progress', 'alpha', 'in_progress', false],
    ['ticket_alpha_resolved', 'alpha', 'resolved', false],
    ['ticket_alpha_deleted', 'alpha', 'open', true],
    ['ticket_beta_resolved', 'beta', 'resolved', false]
  ] as const) {
    await db.query(`INSERT INTO tickets (id,organization_id,account_id,title,description,status,created_by,deleted_at)
      VALUES ($1,$2,$3,'Fixture','Fixture',$4,$5,CASE WHEN $6 THEN now() ELSE NULL END)`, [id, org, `acct_${org}`, status, `${org}_operator`, deleted]);
  }
  await db.query("INSERT INTO organizations VALUES ('empty','Empty organization')");
  await db.query("INSERT INTO users VALUES ('empty_analyst','empty','analyst')");
  tokens.empty = 'e'.repeat(64);
  await db.query("INSERT INTO tokens(hash,user_id,expires_at) VALUES($1,'empty_analyst',now()+interval '1 day')", [hashToken(tokens.empty)]);
  server = createApp(db).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}`;
});
after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await db.close(); });

test('all three MCP roles get accurate organization-only counts, excluding deleted tickets', async () => {
  for (const role of ['analyst', 'operator', 'administrator']) {
    const connection = await connectMcp(tokens[`alpha_${role}`], `${base}/mcp`);
    try {
      const definition = connection.tools.find(tool => tool.name === 'generate_report');
      assert(definition); assert.equal(definition.annotations?.readOnlyHint, true);
      const result = await connection.client.callTool({ name: 'generate_report', arguments: {} });
      assert(!result.isError); assert.deepEqual(result.structuredContent, expected);
      const events = (await db.query("SELECT outcome,reason FROM audit_events WHERE user_id=$1 AND tool='generate_report'", [`alpha_${role}`])).rows;
      assert(events.some(e => e.outcome === 'authorized' && e.reason === 'reports:read'));
      assert(events.some(e => e.outcome === 'succeeded'));
    } finally { await connection.client.close(); }
  }
});

test('beta gets its own counts and an empty organization gets zeros', async () => {
  for (const [token, org, total, open, resolved] of [
    [tokens.beta, 'beta', 2, 1, 1], [tokens.empty, 'empty', 0, 0, 0]
  ] as const) {
    const connection = await connectMcp(token, `${base}/mcp`);
    try {
      const result = await connection.client.callTool({ name: 'generate_report', arguments: { reportType: 'ticket_status' } });
      assert.deepEqual(result.structuredContent, { report: { reportType: 'ticket_status', organizationId: org, totalTickets: total, byStatus: { open, in_progress: 0, resolved } } });
    } finally { await connection.client.close(); }
  }
});

test('report input cannot override organization, inject SQL, or select arbitrary report types', async () => {
  const before = reportQueries;
  for (const args of [{ organizationId: 'beta' }, { reportType: 'arbitrary_sql' }, { sql: 'SELECT * FROM tickets' }, { reportType: {} }]) {
    const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.alpha}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_report', arguments: args } }) });
    assert.equal((await response.json()).error.message, 'invalid_input');
  }
  assert.equal(reportQueries, before);
  assert.throws(() => authorizeTool({ user_id: 'unknown', organization_id: 'alpha', role: 'unknown' }, 'generate_report', {}), /permission/);
});

test('web API uses the same report and administrators can filter its audit events', async () => {
  let adminCookie = '';
  for (const role of ['analyst', 'operator', 'administrator']) {
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tokens[`alpha_${role}`] }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const { csrfToken } = await login.json();
    const report = await fetch(`${base}/api/tools/generate_report`, { method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(report.status, 200); assert.deepEqual(await report.json(), expected);
    if (role === 'administrator') adminCookie = cookie;
  }
  const audit = await fetch(`${base}/api/audit?tool=generate_report`, { headers: { Cookie: adminCookie } });
  const data = await audit.json();
  assert(data.events.length > 0);
  assert(data.events.every((event: { tool: string; user_id: string }) => event.tool === 'generate_report' && event.user_id.startsWith('alpha_')));
});

test('missing credentials and audit outages prevent report execution', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'generate_report', arguments: {} } });
  const before = reportQueries;
  const missing = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  assert.equal(missing.status, 401);
  failAudit = true;
  try {
    const failed = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${tokens.alpha}`, 'Content-Type': 'application/json' }, body });
    assert.equal(failed.status, 503);
  } finally { failAudit = false; }
  assert.equal(reportQueries, before);
});

test('terminal report demo prints the actual MCP report', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/report-demo.ts'], {
    env: { ...process.env, MCP_TOKEN: tokens.alpha, MCP_URL: `${base}/mcp` }, timeout: 15000
  });
  assert.deepEqual(JSON.parse(stdout), expected);
});
