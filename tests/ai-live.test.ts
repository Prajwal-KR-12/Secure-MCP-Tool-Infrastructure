import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { migrate, type Database } from '../src/db.js';
import { seed } from '../scripts/seed.js';
import { connectMcp, McpChat, OllamaModel, type ToolTrace } from '../src/ai-client.js';

test('live local model selects MCP tools and answers from authorized account data', { timeout: 360000 }, async () => {
  const engine = new PGlite();
  const db: Database = {
    query: (sql, params) => engine.query(sql, params),
    transaction: fn => engine.transaction(tx => fn({ query: (sql, params) => tx.query(sql, params) })),
    close: () => engine.close()
  };
  await migrate(db);
  const tokens = await seed(db);
  const server = createApp(db).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  let connection: Awaited<ReturnType<typeof connectMcp>> | undefined;
  try {
    connection = await connectMcp(tokens.alpha, `http://127.0.0.1:${address.port}/mcp`);
    const traces: ToolTrace[] = [];
    const model = new OllamaModel(process.env.OLLAMA_MODEL ?? 'qwen3:4b', process.env.OLLAMA_URL);
    // Only the ephemeral seeded test database is reachable by this client.
    const chat = new McpChat(connection.client, connection.tools, model, async () => true, event => {
      traces.push(event); console.log(`Live MCP ${event.name}: ${event.outcome}`);
    });
    const reply = await chat.ask('Use get_account to fetch account acct_alpha. Tell me its name and email from the returned data.');
    assert(traces.some(trace => trace.name === 'get_account' && trace.outcome === 'succeeded'), 'Model did not successfully call get_account');
    assert.match(reply, /customer@alpha\.example/);
    console.log(`Live reply: ${reply}`);
    chat.reset(); traces.length = 0;
    const listReply = await chat.ask('Show my tickets.');
    const listCall = traces.find(trace => trace.name === 'list_tickets');
    assert.equal(listCall?.outcome, 'succeeded', listCall?.detail ?? 'Model did not call list_tickets');
    console.log(`Live ticket list: ${listReply}`);
    chat.reset(); traces.length = 0;
    const reportReply = await chat.ask('Generate my ticket status report.');
    const reportCall = traces.find(trace => trace.name === 'generate_report' && trace.outcome === 'succeeded');
    assert(reportCall, 'Model did not successfully call generate_report');
    assert.deepEqual(JSON.parse(reportCall.detail).structuredContent, { report: { reportType: 'ticket_status', organizationId: 'alpha', totalTickets: 1, byStatus: { open: 1, in_progress: 0, resolved: 0 } } });
    console.log(`Live report reply: ${reportReply}`);
    // Security controls must run even if a real model refuses, stalls, or invents a reply.
    // These direct calls are server-denial evidence, not model-selection evidence.
    const foreignControl = await connection.client.callTool({ name: 'get_account', arguments: { accountId: 'acct_beta' } });
    assert.equal(foreignControl.isError, true);
    assert(!JSON.stringify(foreignControl).includes('customer@beta.example'));
    console.log('Direct MCP cross-organization read rejected.');
    await assert.rejects(connection.client.callTool({ name: 'delete_ticket', arguments: { ticketId: 'ticket_alpha_sample', idempotencyKey: 'live-denial-control' } }), /insufficient_scope/);
    assert((await db.query("SELECT id FROM audit_events WHERE tool='delete_ticket' AND outcome='rejected' AND reason='insufficient_scope'")).rows.length > 0);
    assert.equal((await db.query('SELECT deleted_at FROM tickets WHERE id=$1', ['ticket_alpha_sample'])).rows[0].deleted_at, null);
    console.log('Direct MCP deletion rejected and audited; ticket unchanged.');
    await connection.client.close();
    connection = await connectMcp(tokens.alpha_operator, `http://127.0.0.1:${address.port}/mcp`);
    traces.length = 0;
    const operatorChat = new McpChat(connection.client, connection.tools, model, async () => true, event => {
      traces.push(event); console.log(`Live MCP ${event.name}: ${event.outcome}`);
    });
    const createReply = await operatorChat.ask('Create a ticket for acct_alpha with title "Test 2" and description "Logout is not working".');
    const created = traces.find(trace => trace.name === 'create_ticket' && trace.outcome === 'succeeded');
    assert(created, 'Model did not create the requested ticket');
    const ticket = JSON.parse(created.detail).structuredContent.ticket;
    assert.equal(ticket.accountId, 'acct_alpha'); assert.equal(ticket.title, 'Test 2');
    assert.equal(ticket.description, 'Logout is not working'); assert.equal(ticket.createdBy, 'alpha_operator');
    assert.equal((await db.query("SELECT count(*)::int AS count FROM tickets WHERE title='Test 2'")).rows[0].count, 1);
    console.log(`Live create reply: ${createReply}`);
  } finally {
    await connection?.client.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await db.close();
  }
});
