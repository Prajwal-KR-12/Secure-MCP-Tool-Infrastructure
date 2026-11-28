import { randomUUID } from 'node:crypto';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Database } from './db.js';
import { authenticate, audit } from './security.js';
import { authorizeTool, executeTool, ToolError, tools } from './tools.js';
import { createWebApi } from './web-api.js';

export function createApp(db: Database) {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  // Local-only service: prevent browser-origin and DNS rebinding requests.
  app.use((req, res, next) => {
    const host = req.headers.host?.split(':')[0];
    const origin = req.headers.origin;
    if (!['127.0.0.1', 'localhost'].includes(host ?? '') ||
      (origin && (req.path === '/mcp' || origin !== `http://${req.headers.host}`))) {
      res.status(403).json({ error: 'Request origin is not allowed' }); return;
    }
    next();
  });
  app.use(express.json({ limit: '16kb' }));
  app.use('/api', createWebApi(db));
  app.use(express.static(fileURLToPath(new URL('../dist/web/', import.meta.url)), { index: 'index.html' }));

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
        try {
          const { tool: definition } = authorizeTool(identity, tool ?? '', req.body.params?.arguments);
          await audit(db, requestId, identity, tool, 'authorized', definition.scope);
        } catch (error) {
          if (!(error instanceof ToolError)) throw error;
          await audit(db, requestId, identity, tool, 'rejected', error.reason);
          res.json({ jsonrpc: '2.0', id: req.body.id ?? null, error: { code: -32602, message: error.reason } }); return;
        }
      }
      server = new McpServer({ name: 'secure-mcp-tool-server', version: '0.1.0' });
      for (const [name, definition] of Object.entries(tools)) {
        server.registerTool(name, {
          description: definition.description,
          inputSchema: definition.input,
          outputSchema: definition.output,
          annotations: { readOnlyHint: !definition.write, destructiveHint: name === 'delete_ticket', openWorldHint: false }
        }, async args => {
          try {
            const output = await executeTool(db, identity, name, args, requestId);
            return { structuredContent: output, content: [{ type: 'text', text: JSON.stringify(output) }] };
          } catch (error) {
            const expected = error instanceof ToolError;
            await audit(db, requestId, identity, name, expected ? 'rejected' : 'failed', expected ? error.reason : 'internal_error');
            return { isError: true, content: [{ type: 'text', text: expected ? error.message : 'Tool unavailable' }] };
          }
        });
      }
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
