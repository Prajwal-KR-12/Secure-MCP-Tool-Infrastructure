import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Database, Queryable } from './db.js';
import { audit, hasScope, type Identity } from './security.js';

const accountId = z.string().regex(/^acct_[a-z0-9_]{1,64}$/);
const ticketId = z.string().regex(/^ticket_[a-zA-Z0-9_-]{1,80}$/);
const idempotencyKey = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/);
const title = z.string().trim().min(1).max(200);
const description = z.string().trim().min(1).max(5000);
const status = z.enum(['open', 'in_progress', 'resolved']);
const ticketSchema = z.object({
  id: ticketId, accountId, title, description, status,
  createdBy: z.string(), createdAt: z.string(), updatedAt: z.string()
}).strict();
const ticketOutput = z.object({ ticket: ticketSchema }).strict();
const columns = `id, account_id AS "accountId", title, description, status,
  created_by AS "createdBy", created_at::text AS "createdAt", updated_at::text AS "updatedAt"`;

export class ToolError extends Error {
  constructor(public reason: string, message: string) { super(message); }
}

type Tool = {
  description: string;
  scope: string;
  write: boolean;
  input: z.ZodObject;
  output: z.ZodObject;
  run: (db: Queryable, identity: Identity, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
};

function notFound(): never { throw new ToolError('not_found', 'Ticket not found'); }

export const tools: Record<string, Tool> = {
  generate_report: {
    description: 'Generate a ticket status report for your organization using database counts. Includes open, in-progress, and resolved tickets; excludes deleted tickets. Available to all staff roles.',
    scope: 'reports:read', write: false,
    input: z.object({ reportType: z.literal('ticket_status').default('ticket_status') }).strict(),
    output: z.object({ report: z.object({
      reportType: z.literal('ticket_status'), organizationId: z.string(),
      totalTickets: z.number().int().nonnegative(),
      byStatus: z.object({ open: z.number().int().nonnegative(), in_progress: z.number().int().nonnegative(), resolved: z.number().int().nonnegative() }).strict()
    }).strict().refine(report => report.totalTickets === report.byStatus.open + report.byStatus.in_progress + report.byStatus.resolved, { message: 'Report counts must add up to the total' }) }).strict(),
    async run(db, identity) {
      const counts = (await db.query(`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE status='open')::int AS open,
        count(*) FILTER (WHERE status='in_progress')::int AS in_progress,
        count(*) FILTER (WHERE status='resolved')::int AS resolved
        FROM tickets WHERE organization_id=$1 AND deleted_at IS NULL`, [identity.organization_id])).rows[0];
      return { report: { reportType: 'ticket_status', organizationId: identity.organization_id,
        totalTickets: counts.total, byStatus: { open: counts.open, in_progress: counts.in_progress, resolved: counts.resolved } } };
    }
  },
  get_account: {
    description: 'Read an account belonging to your organization.', scope: 'accounts:read', write: false,
    input: z.object({ accountId }).strict(),
    output: z.object({ account: z.object({ id: z.string(), name: z.string(), email: z.string().email() }).strict() }).strict(),
    async run(db, identity, args) {
      const result = await db.query('SELECT id, name, email FROM accounts WHERE id = $1 AND organization_id = $2', [args.accountId, identity.organization_id]);
      if (!result.rows[0]) throw new ToolError('not_found', 'Account not found');
      return { account: result.rows[0] };
    }
  },
  list_tickets: {
    description: 'List non-deleted tickets in your organization, with bounded pagination.', scope: 'tickets:read', write: false,
    input: z.object({ limit: z.number().int().min(1).max(50).default(20), afterId: ticketId.optional() }).strict(),
    output: z.object({ tickets: z.array(ticketSchema).max(50), nextCursor: ticketId.nullable() }).strict(),
    async run(db, identity, args) {
      const result = await db.query(`SELECT ${columns} FROM tickets
        WHERE organization_id = $1 AND deleted_at IS NULL AND ($2::text IS NULL OR id > $2)
        ORDER BY id LIMIT $3`, [identity.organization_id, args.afterId ?? null, Number(args.limit) + 1]);
      const more = result.rows.length > Number(args.limit);
      const rows = result.rows.slice(0, Number(args.limit));
      return { tickets: rows, nextCursor: more ? rows.at(-1)!.id : null };
    }
  },
  get_ticket: {
    description: 'Read a non-deleted ticket belonging to your organization.', scope: 'tickets:read', write: false,
    input: z.object({ ticketId }).strict(), output: ticketOutput,
    async run(db, identity, args) {
      const result = await db.query(`SELECT ${columns} FROM tickets WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`, [args.ticketId, identity.organization_id]);
      return { ticket: result.rows[0] ?? notFound() };
    }
  },
  create_ticket: {
    description: 'Create a support ticket for an account in your organization. Requires operator or administrator.', scope: 'tickets:create', write: true,
    input: z.object({ accountId, title, description, idempotencyKey }).strict(), output: ticketOutput,
    async run(db, identity, args) {
      const account = await db.query('SELECT id FROM accounts WHERE id = $1 AND organization_id = $2', [args.accountId, identity.organization_id]);
      if (!account.rows[0]) throw new ToolError('not_found', 'Account not found');
      const result = await db.query(`INSERT INTO tickets (id, organization_id, account_id, title, description, created_by)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${columns}`,
      [`ticket_${randomUUID()}`, identity.organization_id, args.accountId, args.title, args.description, identity.user_id]);
      return { ticket: result.rows[0] };
    }
  },
  update_ticket: {
    description: 'Update the title, description, or status of a ticket in your organization. Requires operator or administrator.', scope: 'tickets:update', write: true,
    input: z.object({ ticketId, title: title.optional(), description: description.optional(), status: status.optional(), idempotencyKey })
      .strict().refine(value => value.title !== undefined || value.description !== undefined || value.status !== undefined, { message: 'Provide at least one field to update' }),
    output: ticketOutput,
    async run(db, identity, args) {
      const result = await db.query(`UPDATE tickets SET title = COALESCE($3,title), description = COALESCE($4,description),
        status = COALESCE($5,status), updated_at = clock_timestamp()
        WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING ${columns}`,
      [args.ticketId, identity.organization_id, args.title ?? null, args.description ?? null, args.status ?? null]);
      return { ticket: result.rows[0] ?? notFound() };
    }
  },
  delete_ticket: {
    description: 'Soft-delete a ticket belonging to your organization. Administrator only.', scope: 'tickets:delete', write: true,
    input: z.object({ ticketId, idempotencyKey }).strict(),
    output: z.object({ ticketId, deleted: z.literal(true) }).strict(),
    async run(db, identity, args) {
      const result = await db.query(`UPDATE tickets SET deleted_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING id`, [args.ticketId, identity.organization_id]);
      if (!result.rows[0]) notFound();
      return { ticketId: result.rows[0].id, deleted: true };
    }
  }
};

export function authorizeTool(identity: Identity, name: string, rawArgs: unknown) {
  const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
  if (!tool) throw new ToolError('unknown_tool', 'Unknown tool');
  if (!hasScope(identity, tool.scope)) throw new ToolError('insufficient_scope', 'You do not have permission for this action');
  const parsed = tool.input.safeParse(rawArgs);
  if (!parsed.success) throw new ToolError('invalid_input', 'Check the required fields and permitted values');
  return { tool, args: parsed.data };
}

export async function executeTool(db: Database, identity: Identity, name: string, rawArgs: unknown, requestId: string) {
  const { tool, args } = authorizeTool(identity, name, rawArgs);
  if (!tool.write) {
    const output = tool.output.parse(await tool.run(db, identity, args));
    await audit(db, requestId, identity, name, 'succeeded', 'ok');
    return output;
  }
  // The mutation, saved retry result, and success audit commit or roll back together.
  return db.transaction(async tx => {
    const params = [identity.organization_id, identity.user_id, name, args.idempotencyKey];
    const normalized = JSON.stringify(Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b))));
    const hash = createHash('sha256').update(normalized).digest('hex');
    await tx.query(`INSERT INTO idempotency_records (organization_id,user_id,tool,key,input_hash)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [...params, hash]);
    const stored = (await tx.query(`SELECT input_hash,result FROM idempotency_records
      WHERE organization_id=$1 AND user_id=$2 AND tool=$3 AND key=$4 FOR UPDATE`, params)).rows[0];
    if (stored.input_hash !== hash) throw new ToolError('idempotency_conflict', 'Idempotency key was already used with different input');
    if (stored.result !== null) {
      const output = tool.output.parse(stored.result);
      await audit(tx, requestId, identity, name, 'succeeded', 'idempotent_replay');
      return output;
    }
    const output = tool.output.parse(await tool.run(tx, identity, args));
    await tx.query(`UPDATE idempotency_records SET result=$5::jsonb
      WHERE organization_id=$1 AND user_id=$2 AND tool=$3 AND key=$4`, [...params, JSON.stringify(output)]);
    await audit(tx, requestId, identity, name, 'succeeded', 'ok');
    return output;
  });
}
