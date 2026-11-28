# Secure MCP Tool Server

An independent personal project: give an AI client typed business tools while the server enforces access. Implements account reads and support-ticket creation, reading, listing, updating, and soft deletion, with hashed bearer tokens, organization isolation, strict schemas, and database-backed audit events.

## Run locally

Requires Node.js 22 or newer. In PowerShell use `npm.cmd` if execution policy blocks `npm.ps1`.

```powershell
npm.cmd install
npm.cmd run check
npm.cmd test
npm.cmd run seed
npm.cmd run dev
```

The seed command prints random local demonstration tokens for three roles in each organization, valid for 24 hours. Reseeding revokes previous demonstration tokens. `alpha` and `beta` remain aliases for their respective analyst tokens. In another terminal, paste the actual **alpha_analyst** token (not the placeholder text):

```powershell
$env:MCP_TOKEN = 'paste-alpha-token-here'
npm.cmd run demo
```

The demo discovers `get_account`, reads `acct_alpha`, and receives the same `Account not found` response for `acct_beta` that a nonexistent account would produce. Do not commit tokens.

By default, PGlite runs an embedded PostgreSQL engine with persistent files in `.data/postgres`, so no database installation is necessary. Stop the server before running the seed command against this embedded database; only one process should open its data directory. Tests use a separate ephemeral database.

For a standalone PostgreSQL instance, set `DATABASE_URL` before seeding and starting the server:

```powershell
$env:DATABASE_URL = 'postgresql://user:password@localhost:5432/secure_mcp'
```

## Request flow

1. Accept local HTTP requests at `http://127.0.0.1:3000/mcp`.
2. Hash the bearer token; check expiry and revocation against the database.
3. Record the request without saving credentials or raw payloads.
4. Validate tool inputs and check the role's required permission for that tool.
5. Record authorization before querying business data.
6. Read or change records only within the authenticated organization.
7. Validate the output and persist the outcome before returning it. Writes, saved retry results, and success audits commit in one database transaction.

## Ticket demo

Stop the old server with Ctrl+C, run `npm.cmd run seed` to add the role users and sample tickets, then restart with `npm.cmd run dev`. Existing accounts and tickets are preserved; old seeded-user tokens are revoked. Copy the new credentials into a second terminal:

```powershell
$env:MCP_TOKEN = 'actual-alpha_analyst-token'
$env:MCP_OPERATOR_TOKEN = 'actual-alpha_operator-token'
$env:MCP_ADMIN_TOKEN = 'actual-alpha_administrator-token'
npm.cmd run demo:tickets
```

Replace each quoted placeholder with its real token from seed output. The script creates a new alpha ticket, tests the permissions, and soft-deletes that new ticket. Expected output:

```text
PASS Operator created ticket: ticket_<generated-id> (status: open)
PASS Retried create returned the same ticket, without a duplicate
PASS Analyst can read the ticket
PASS Analyst deletion rejected; ticket unchanged
PASS Operator deletion rejected; ticket unchanged
PASS Operator updated status to in_progress
PASS Alpha administrator cannot delete a beta ticket
PASS Administrator soft-deleted the ticket; ordinary reads cannot see it
```

| Role | Account/ticket reads | Create/update tickets | Soft-delete tickets |
|---|---|---|---|
| Analyst | Yes | No | No |
| Operator | Yes | Yes | No |
| Administrator | Yes | Yes | Yes |

Every operation remains within the user's organization. Seeded tickets are `ticket_alpha_sample` and `ticket_beta_sample`.

Every write requires an `idempotencyKey`: reuse the same key for a retry of the same operation, and a new key for a new operation. Reusing a key with different input is rejected. Keys are scoped to organization, user, and tool. Saved retry results currently have no expiration.

See [the ticket code walkthrough](docs/tickets-walkthrough.md) for the implementation and interview explanation.

If audit persistence fails, execution fails closed. If the database itself is unavailable, a failed request cannot be recorded there. Received events without a terminal event indicate interrupted or incomplete requests.

## Current boundary

- Uses the official MCP SDK's stateless Streamable HTTP transport and scripted client. The dependency lockfile pins the tested versions.
- Authentication is a custom local bearer-token setup, not an OAuth implementation. No public deployment or universal client compatibility is claimed.
- Six tools exist: `get_account`, `list_tickets`, `get_ticket`, `create_ticket`, `update_ticket`, and `delete_ticket`. Reports remain a later milestone.
- Ticket writes use role-based scopes, organization isolation, transactional success auditing, and idempotency keys. The role is assigned by the server; clients cannot grant themselves permissions through tool arguments.
- Audit events are persisted but database-level append-only privileges, rate limiting, the inspector, and OAuth remain later milestones.
- Host/origin rejections happen before the authenticated MCP pipeline and are not currently persisted as audit events.
- Accounts are synthetic; do not use real customer data at this stage.

## Verification

`npm.cmd test` exercises a real MCP client over HTTP, permitted and cross-organization reads and writes, the role matrix, soft deletion, pagination, concurrent retries, changed-input retry conflicts, transaction rollback on audit failures, nonexistent records, invalid/expired/revoked credentials, strict inputs, malformed JSON, origin rejection, database persistence, credential exclusion from audit events, and the user-facing ticket demo. Tests use embedded PostgreSQL; the standalone PostgreSQL adapter is not integration-tested here.

## Interview explanation

“I am building a secure bridge between an AI assistant and a support system. My MCP server authenticates callers and enforces role and organization boundaries for account reads and ticket operations. A read-only user cannot delete a ticket, even by calling the tool directly. Writes and their success audit events commit together, and retry keys prevent duplicate effects. I test these boundaries through actual MCP requests.”
