import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

if (!process.env.MCP_TOKEN) throw new Error('Set MCP_TOKEN to the alpha token printed by npm run seed.');
const client = new Client({ name: 'local-demo', version: '0.1.0' });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3000/mcp'), {
    requestInit: { headers: { Authorization: `Bearer ${process.env.MCP_TOKEN}` } }
  }));
  console.log('Available tools:', (await client.listTools()).tools.map(t => t.name));
  for (const accountId of ['acct_alpha', 'acct_beta']) {
    console.log(accountId, await client.callTool({ name: 'get_account', arguments: { accountId } }));
  }
} finally { await client.close(); }
