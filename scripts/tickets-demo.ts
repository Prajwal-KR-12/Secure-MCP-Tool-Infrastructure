import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const clients: Client[] = [];
const endpoint = new URL(process.env.MCP_URL ?? 'http://127.0.0.1:3000/mcp');
const names = ['MCP_TOKEN', 'MCP_OPERATOR_TOKEN', 'MCP_ADMIN_TOKEN'] as const;
for (const name of names) {
  if (!/^[a-f0-9]{64}$/.test(process.env[name] ?? '')) {
    throw new Error(`Set ${name} to the real alpha ${name === 'MCP_TOKEN' ? 'analyst' : name === 'MCP_OPERATOR_TOKEN' ? 'operator' : 'administrator'} token printed by npm run seed. Placeholder text is not a token.`);
  }
}

async function connect(name: typeof names[number]) {
  const client = new Client({ name: 'tickets-demo', version: '0.2.0' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${process.env[name]}` } }
  }));
  return client;
}

try {
  const analyst = await connect('MCP_TOKEN');
  const operator = await connect('MCP_OPERATOR_TOKEN');
  const admin = await connect('MCP_ADMIN_TOKEN');
  const key = randomUUID();
  const args = { accountId: 'acct_alpha', title: 'Cannot log in', description: 'Customer sees an error when signing in.', idempotencyKey: key };
  const created = await operator.callTool({ name: 'create_ticket', arguments: args });
  assert(!created.isError, 'Operator could not create a ticket; check your role tokens.');
  const ticket = (created.structuredContent as Record<string, unknown>).ticket as Record<string, unknown>;
  console.log(`PASS Operator created ticket: ${ticket.id} (status: ${ticket.status})`);

  const retry = await operator.callTool({ name: 'create_ticket', arguments: args });
  assert.deepEqual(retry.structuredContent, created.structuredContent);
  console.log('PASS Retried create returned the same ticket, without a duplicate');

  const read = await analyst.callTool({ name: 'get_ticket', arguments: { ticketId: ticket.id } });
  assert(!read.isError);
  console.log('PASS Analyst can read the ticket');

  for (const [role, client] of [['Analyst', analyst], ['Operator', operator]] as const) {
    await assert.rejects(() => client.callTool({ name: 'delete_ticket', arguments: { ticketId: ticket.id, idempotencyKey: key } }), /insufficient_scope/);
    const unchanged = await analyst.callTool({ name: 'get_ticket', arguments: { ticketId: ticket.id } });
    assert.deepEqual(unchanged.structuredContent, created.structuredContent);
    console.log(`PASS ${role} deletion rejected; ticket unchanged`);
  }

  const updated = await operator.callTool({ name: 'update_ticket', arguments: { ticketId: ticket.id, status: 'in_progress', idempotencyKey: key } });
  assert(!updated.isError);
  assert.equal(((updated.structuredContent as Record<string, unknown>).ticket as Record<string, unknown>).status, 'in_progress');
  console.log('PASS Operator updated status to in_progress');

  const foreign = await admin.callTool({ name: 'delete_ticket', arguments: { ticketId: 'ticket_beta_sample', idempotencyKey: key } });
  assert.equal(foreign.isError, true);
  console.log('PASS Alpha administrator cannot delete a beta ticket');

  const deleted = await admin.callTool({ name: 'delete_ticket', arguments: { ticketId: ticket.id, idempotencyKey: key } });
  assert(!deleted.isError);
  const hidden = await analyst.callTool({ name: 'get_ticket', arguments: { ticketId: ticket.id } });
  assert.equal(hidden.isError, true);
  console.log('PASS Administrator soft-deleted the ticket; ordinary reads cannot see it');
} finally {
  await Promise.all(clients.map(client => client.close()));
}
