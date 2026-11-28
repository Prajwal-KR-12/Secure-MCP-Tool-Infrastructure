import { randomUUID } from 'node:crypto';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Database } from './db.js';
import { authenticate, audit, canReadAccounts } from './security.js';

const inputSchema = z.object({ accountId: z.string().regex(/^acct_[a-z0-9_]{1,64}$/) }).strict();
const outputSchema = z.object({ account: z.object({ id: z.string(), name: z.string(), email: z.string().email() }).strict() }).strict();

export function createApp(db: Database) {
  const app = express();
  app.disable('x-powered-by');
  // Local-only service: prevent browser-origin and DNS rebinding requests.
  app.use((req, res, next) => {
    const host = req.headers.host?.split(':')[0];
    if (!['127.0.0.1', 'localhost'].includes(host ?? '') || req.headers.origin) {
      res.status(403).json({ error: 'Request origin is not allowed' }); return;
    }
    next();
  });
  app.use(express.json({ limit: '16kb' }));

  app.post('/mcp', async (req, res) => {
    const requestId = randomUUID();
    res.setHeader('X-Request-Id', requestId);
    let server: McpServer | undefined;
    let transport: StreamableHTTPServerTransport | undefined;
    try {
      const identity = await authenticate(db, req.headers.authorization);
      const isCall = req.body?.method === 'tools/call';
      const tool = isCall && typeof req.body?.params?.name === 'string' ? req.body.params.name.slice(0, 100) : null;
      await audit(db, requestId, identity, tool, 'received', identity ? 'authenticated' : 'unauthenticated');
      if (!identity) {
        await audit(db, requestId, undefined, tool, 'rejected', 'invalid_credentials');
        res.setHeader('WWW-Authenticate', 'Bearer');
        res.status(401).json({ error: 'Authentication required' }); return;
      }
      if (isCall) {
        const reason = tool !== 'get_account' ? 'unknown_tool'
          : !canReadAccounts(identity) ? 'insufficient_scope'
          : !inputSchema.safeParse(req.body.params.arguments).success ? 'invalid_input' : undefined;
        if (reason) {
          await audit(db, requestId, identity, tool, 'rejected', reason);
          res.json({ jsonrpc: '2.0', id: req.body.id ?? null, error: { code: -32602, message: reason } }); return;
        }
        await audit(db, requestId, identity, tool, 'authorized', 'accounts:read');
      }
      server = new McpServer({ name: 'secure-mcp-tool-server', version: '0.1.0' });
      server.registerTool('get_account', {
        description: 'Read an account belonging to your organization.',
        inputSchema: inputSchema.shape,
        outputSchema: outputSchema.shape,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
      }, async ({ accountId }) => {
        try {
          const result = await db.query<{ id: string; name: string; email: string }>(
            'SELECT id, name, email FROM accounts WHERE id = $1 AND organization_id = $2', [accountId, identity.organization_id]);
          if (!result.rows[0]) {
            await audit(db, requestId, identity, 'get_account', 'rejected', 'not_found');
            return { isError: true, content: [{ type: 'text', text: 'Account not found' }] };
          }
          const output = outputSchema.parse({ account: result.rows[0] });
          await audit(db, requestId, identity, 'get_account', 'succeeded', 'ok');
          return { structuredContent: output, content: [{ type: 'text', text: JSON.stringify(output) }] };
        } catch {
          await audit(db, requestId, identity, 'get_account', 'failed', 'internal_error');
          return { isError: true, content: [{ type: 'text', text: 'Tool unavailable' }] };
        }
      });
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      const activeServer = server;
      const activeTransport = transport;
      res.on('close', () => { void activeTransport.close().catch(() => {}); void activeServer.close().catch(() => {}); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      if (!isCall) await audit(db, requestId, identity, null, 'completed', 'protocol_request');
    } catch {
      if (!res.headersSent) res.status(503).json({ error: 'Service unavailable' });
    }
  });
  app.all('/mcp', (_req, res) => { res.setHeader('Allow', 'POST'); res.status(405).end(); });
  app.use(async (err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    try {
      await audit(db, randomUUID(), undefined, null, 'rejected', 'invalid_request_body');
      res.status(400).json({ error: 'Invalid request body' });
    } catch { res.status(503).json({ error: 'Service unavailable' }); }
  });
  return app;
}
