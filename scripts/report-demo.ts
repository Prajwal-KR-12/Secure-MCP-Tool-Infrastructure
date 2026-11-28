import { connectMcp } from '../src/ai-client.js';

const connection = await connectMcp(process.env.MCP_TOKEN ?? '', process.env.MCP_URL);
try {
  const result = await connection.client.callTool({ name: 'generate_report', arguments: { reportType: 'ticket_status' } });
  if (result.isError) throw new Error('Report failed. Inspect the server audit events for this request.');
  console.log(JSON.stringify(result.structuredContent, null, 2));
} finally { await connection.client.close(); }
