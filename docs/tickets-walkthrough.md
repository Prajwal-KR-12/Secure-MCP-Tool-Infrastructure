# How the ticket phase was built

This phase adds real write operations to the existing MCP server. There is still no website or connected AI model: a scripted MCP client sends the requests.

## 1. Store tickets and retry records — `src/db.ts`

The `tickets` table holds the ticket ID, organization, customer account, title, description, status, creator, timestamps, and optional deletion timestamp. A composite foreign key ensures a ticket's account belongs to its organization.

`idempotency_records` stores a write's retry key, normalized-input hash, and successful result. It distinguishes the same retry from a conflicting request.

`migrate` adds tables without dropping existing data. `Database.transaction` uses a dedicated connection for standalone PostgreSQL and PGlite's transaction API for the embedded database. The callback either commits all statements or rolls them back.

## 2. Create users with different permissions — `scripts/seed.ts`, `src/security.ts`

Each organization gets an analyst, operator, and administrator, plus a sample ticket. Tokens are random, hashed in storage, and expire after 24 hours. Seed output labels each role's token. Reseeding revokes previous tokens for these demonstration users; existing ticket edits and deletions are preserved.

`hasScope` checks a server-owned role-to-permission map:

- Analyst: read accounts and tickets.
- Operator: read, create, and update tickets.
- Administrator: those permissions plus soft deletion.

The user does not submit a role or organization in the tool input. Both come from the authenticated identity.

## 3. Define the tools — `src/tools.ts`

Each tool has a description, required scope, input schema, output schema, read/write flag, and execution function. The tool catalogue is the shared source for preflight validation and MCP registration.

Example request to raise a ticket:

```json
{
  "accountId": "acct_alpha",
  "title": "Cannot log in",
  "description": "Customer sees an error when signing in.",
  "idempotencyKey": "login-issue-001"
}
```

The server generates the ticket ID and timestamps, sets status to `open`, and assigns the authenticated organization and creator. It checks that `acct_alpha` belongs to that organization. Validation confirms the input is well-formed; it does not determine whether the reported problem is true.

`update_ticket` accepts only title, description, and status changes. It requires at least one change. It cannot change the owner, creator, or customer account. Status values are `open`, `in_progress`, and `resolved`.

`delete_ticket` sets `deleted_at`; it does not remove the record. Reads and lists filter out deleted tickets. `list_tickets` uses an ID cursor, defaults to 20 records, and allows at most 50 per page.

## 4. Enforce permission before execution — `src/app.ts`

For every tool call:

1. Authenticate the token and record receipt.
2. Look up the tool definition.
3. Check the identity's required scope.
4. Validate the arguments, including rejecting unknown fields.
5. Record authorization, or record rejection and stop.
6. Execute the registered MCP callback.

An analyst calling `delete_ticket` receives `insufficient_scope` before any deletion query runs. Adding a field such as `role: "administrator"` cannot grant permission. MCP read-only annotations are descriptive; server checks enforce permission.

The tool's SQL also includes `organization_id = authenticated organization`. Even an alpha administrator receives `Ticket not found` when targeting beta's ticket. Missing and foreign tickets have the same response.

## 5. Commit writes, retry results, and audits together — `executeTool`

Writes run inside a database transaction:

```text
Reserve and lock the caller/tool/key retry record
    ↓
Compare the normalized input hash
    ↓
Same completed request? Return its saved result and audit the replay
    ↓ otherwise
Perform the write, validate output, save result, record success
    ↓
Commit all changes together
```

The unique retry key and row lock coordinate concurrent requests. A repeated successful create returns the same ticket ID. A key used with changed input fails. Permissions are checked again on every request before a retry can return its saved result.

If writing the success audit fails, the ticket mutation and retry record roll back. The server then attempts to record a failure outside that transaction. A complete database outage cannot be audited into that unavailable database; execution still fails closed.

## 6. Demonstrate and test — `scripts/tickets-demo.ts`, `tests/server.test.ts`

The demo connects three clients with the actual alpha role tokens. It creates and reads a ticket, proves analyst/operator deletion is rejected without changing the ticket, updates its status, blocks cross-organization deletion, and lets the administrator soft-delete it.

The automated suite checks those behaviors as well as strict validation, pagination, duplicate concurrent requests, retry conflicts, update/delete retries, and rollback when success auditing fails. The demo itself is also run by the tests against an ephemeral server.

## Explain it in an interview

“I extended my MCP server with support-ticket tools. Each tool declares its input/output schemas and required permission. The server authenticates callers, checks their role, and constrains database operations to their organization. I use transactions so a write cannot commit without its success audit, and idempotency keys prevent duplicate effects on retries. Tests prove that read-only users cannot delete existing tickets and administrators cannot access another organization's tickets.”
