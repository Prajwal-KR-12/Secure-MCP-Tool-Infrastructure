import { randomBytes, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { Database } from './db.js';
import { audit, authenticate, hashToken, type Identity } from './security.js';
import { authorizeTool, executeTool, ToolError } from './tools.js';

const cookieName = 'mcp_session';
const cookieOptions = { httpOnly: true, sameSite: 'strict' as const, path: '/api' };
const csrfFor = (session: string) => hashToken(`csrf:${session}`);
const loginSchema = z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const pageSchema = z.object({ afterId: z.string().max(100).optional() }).strict();
const auditSchema = z.object({
  tool: z.string().max(100).optional(), outcome: z.enum(['received', 'authorized', 'succeeded', 'rejected', 'failed', 'completed']).optional(),
  cursor: z.string().max(200).optional()
}).strict();

function sessionFrom(cookie: string | undefined) {
  return cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1) ?? '';
}

export function createWebApi(db: Database) {
  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  router.post('/login', async (req, res) => {
    const requestId = randomUUID();
    res.setHeader('X-Request-Id', requestId);
    try {
      const input = loginSchema.safeParse(req.body);
      const identity = input.success ? await authenticate(db, `Bearer ${input.data.token}`) : undefined;
      if (!identity || !input.success) {
        await audit(db, requestId, undefined, 'web_login', 'rejected', 'invalid_credentials');
        res.status(401).json({ error: 'Token is invalid, expired, or revoked. Use a current token from seed.' }); return;
      }
      const session = randomBytes(32).toString('hex');
      await db.transaction(async tx => {
        await tx.query('DELETE FROM browser_sessions WHERE expires_at <= now()');
        await tx.query('INSERT INTO browser_sessions (hash,token_hash) VALUES ($1,$2)', [hashToken(session), hashToken(input.data.token)]);
        await audit(tx, requestId, identity, 'web_login', 'succeeded', 'ok');
      });
      res.cookie(cookieName, session, { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 });
      res.json({ identity, csrfToken: csrfFor(session) });
    } catch { res.status(503).json({ error: 'Sign-in is unavailable. Check that the database is running.' }); }
  });

  router.use(async (req, res, next) => {
    const requestId = randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    try {
      const session = sessionFrom(req.headers.cookie);
      const rows = /^[a-f0-9]{64}$/.test(session) ? (await db.query<Identity>(`SELECT u.id AS user_id, u.organization_id, u.role
        FROM browser_sessions s JOIN tokens t ON t.hash=s.token_hash JOIN users u ON u.id=t.user_id
        WHERE s.hash=$1 AND s.expires_at > now() AND t.expires_at > now() AND NOT t.revoked`, [hashToken(session)])).rows : [];
      const identity = rows[0];
      if (!identity) {
        await audit(db, requestId, undefined, 'web_request', 'rejected', 'invalid_session');
        res.clearCookie(cookieName, cookieOptions);
        res.status(401).json({ error: 'Your session ended. Sign in with a current token.' }); return;
      }
      res.locals.identity = identity;
      res.locals.session = session;
      if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-csrf-token'] !== csrfFor(session)) {
        await audit(db, requestId, identity, 'web_request', 'rejected', 'invalid_csrf');
        res.status(403).json({ error: 'Request verification failed. Refresh the page and try again.' }); return;
      }
      next();
    } catch { res.status(503).json({ error: 'Service unavailable. Try again shortly.' }); }
  });

  router.get('/session', (_req, res) => {
    res.json({ identity: res.locals.identity, csrfToken: csrfFor(res.locals.session) });
  });
  router.post('/logout', async (_req, res) => {
    await db.transaction(async tx => {
      await tx.query('DELETE FROM browser_sessions WHERE hash=$1', [hashToken(res.locals.session)]);
      await audit(tx, res.locals.requestId, res.locals.identity, 'web_logout', 'succeeded', 'ok');
    });
    res.clearCookie(cookieName, cookieOptions);
    res.json({ ok: true });
  });

  router.get('/accounts', async (req, res) => {
    const input = pageSchema.safeParse(req.query);
    if (!input.success) { res.status(400).json({ error: 'Invalid account pagination' }); return; }
    const identity: Identity = res.locals.identity;
    const result = await db.query(`SELECT id,name,email FROM accounts WHERE organization_id=$1
      AND ($2::text IS NULL OR id > $2) ORDER BY id LIMIT 51`, [identity.organization_id, input.data.afterId ?? null]);
    const accounts = result.rows.slice(0, 50);
    await audit(db, res.locals.requestId, identity, 'web_list_accounts', 'succeeded', 'ok');
    res.json({ accounts, nextCursor: result.rows.length > 50 ? accounts.at(-1)!.id : null });
  });

  router.post('/tools/:name', async (req, res) => {
    const identity: Identity = res.locals.identity;
    const name = String(req.params.name);
    const requestId: string = res.locals.requestId;
    try {
      await audit(db, requestId, identity, name.slice(0, 100), 'received', 'web');
      const { tool } = authorizeTool(identity, name, req.body);
      await audit(db, requestId, identity, name, 'authorized', tool.scope);
      const result = await executeTool(db, identity, name, req.body, requestId);
      res.json(result);
    } catch (error) {
      const expected = error instanceof ToolError;
      await audit(db, requestId, identity, name.slice(0, 100), expected ? 'rejected' : 'failed', expected ? error.reason : 'internal_error');
      const status = !expected ? 503 : error.reason === 'insufficient_scope' ? 403 : error.reason === 'not_found' ? 404 : error.reason === 'idempotency_conflict' ? 409 : 400;
      res.status(status).json({ error: expected ? error.message : 'Action unavailable. Try again with the same request.', code: expected ? error.reason : 'internal_error' });
    }
  });

  router.use('/audit', async (_req, res, next) => {
    if (res.locals.identity.role !== 'administrator') {
      await audit(db, res.locals.requestId, res.locals.identity, 'web_audit', 'rejected', 'insufficient_scope');
      res.status(403).json({ error: 'Audit events are available to administrators only.' }); return;
    }
    next();
  });
  router.get('/audit', async (req, res) => {
    const input = auditSchema.safeParse(req.query);
    if (!input.success) { res.status(400).json({ error: 'Invalid audit filters' }); return; }
    const { tool, outcome, cursor } = input.data;
    let timestamp: string | null = null;
    let id: string | null = null;
    if (cursor) {
      try {
        const parsed = z.tuple([z.string().datetime(), z.string().uuid()]).parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
        [timestamp, id] = parsed;
      } catch { res.status(400).json({ error: 'Invalid audit cursor' }); return; }
    }
    const result = await db.query(`SELECT id,request_id,created_at,user_id,tool,outcome,reason,
      to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time FROM audit_events
      WHERE organization_id=$1 AND ($2::text IS NULL OR tool=$2) AND ($3::text IS NULL OR outcome=$3)
      AND ($4::timestamptz IS NULL OR (created_at,id) < ($4::timestamptz,$5::text))
      ORDER BY created_at DESC,id DESC LIMIT 51`, [res.locals.identity.organization_id, tool || null, outcome || null, timestamp, id]);
    const events = result.rows.slice(0, 50);
    const last = events.at(-1);
    const nextCursor = result.rows.length > 50 && last ? Buffer.from(JSON.stringify([last.cursor_time, last.id])).toString('base64url') : null;
    res.json({ events, nextCursor });
  });
  router.get('/audit/:requestId', async (req, res) => {
    const parsed = z.string().uuid().safeParse(req.params.requestId);
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request ID' }); return; }
    const events = (await db.query(`SELECT id,request_id,created_at,user_id,tool,outcome,reason FROM audit_events
      WHERE organization_id=$1 AND request_id=$2 ORDER BY sequence`, [res.locals.identity.organization_id, parsed.data])).rows;
    if (!events.length) { res.status(404).json({ error: 'Request not found' }); return; }
    res.json({ events });
  });
  router.use((_req, res) => { res.status(404).json({ error: 'API endpoint not found' }); });
  router.use((error: unknown, _req: import('express').Request, res: import('express').Response, _next: import('express').NextFunction) => {
    if (!res.headersSent) res.status(503).json({ error: 'Service unavailable. Try again shortly.' });
  });
  return router;
}
