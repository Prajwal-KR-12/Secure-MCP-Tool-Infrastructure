# Secure MCP Tool Server

An independent personal project: give an AI client typed business tools while the server enforces access. Implements account reads and support-ticket creation, reading, listing, updating, and soft deletion, with hashed bearer tokens, organization isolation, strict schemas, and database-backed audit events.

Includes a React website for staff ticket management and an administrator audit inspector. Website requests use the same tool permissions, schemas, transactions, and business logic as MCP calls.

## Chat with a free local AI model

The project includes a natural-language MCP client using **Qwen3 4B through Ollama**, with no paid API key. Install [Ollama for Windows](https://ollama.com/download/windows) if needed, reopen PowerShell, and download the model once:

```powershell
ollama pull qwen3:4b
```

Keep Ollama and `npm.cmd run dev` running. In a separate project terminal:

```powershell
$env:MCP_TOKEN = 'ACTUAL_ALPHA_ANALYST_TOKEN'
npm.cmd run chat
```

Replace the placeholder with a real current token from seed. Try `Fetch account acct_alpha details` or `Show my tickets`. The model selects tools; the host executes them through the real MCP connection. Writes ask for confirmation, then remain subject to server authorization. Switch to an operator token and restart chat to create/update tickets. Use `/reset` for a new conversation and `/exit` to quit.

The local model uses constrained JSON actions based on the discovered tool schemas to avoid free-form reasoning and invalid argument fields. If a model turn fails before any write, you can try another prompt without resetting. If an operation completed but its model summary failed, the client displays the verified server result. Only an uncertain write outcome blocks further turns until you inspect the audit log and reset.

The model is a roughly 2.5 GB download, and inference speed depends on hardware. Its service runs on port 11434; our server runs on port 3000. This is a local AI client, not a connection to the ChatGPT app. See [the AI connection walkthrough](docs/ai-client-walkthrough.md) for exact setup, examples, security boundaries, and troubleshooting.

`npm.cmd test` includes controlled-model MCP integration tests. `npm.cmd run test:ai:live` separately checks real-model tool calling once Ollama and the model are installed; it uses an isolated database.

## Generate a ticket report

Restart the server and AI chat to discover the new tool; current tokens still work. Ask: **Generate my ticket status report.** All three roles have report access, and deleted tickets are excluded.

Run `npm.cmd run demo:report` in the terminal where `MCP_TOKEN` is set to see the exact counts without the AI. Administrators can filter the audit page by `generate_report`. See [the report walkthrough](docs/reports-walkthrough.md) for the schema, examples, and implementation.

## Open the website

Start the project (stop any old server first with Ctrl+C):

```powershell
npm.cmd run dev
```

Open **http://127.0.0.1:3000/** in your browser. `/mcp` is still the protocol endpoint, not the website.

Paste a real, current seeded token into the sign-in form. Use `alpha_analyst` to inspect tickets, `alpha_operator` to create/update them, or `alpha_administrator` to additionally delete tickets and inspect audit events. The role and organization come from the token; there is no role selector. Sign out before switching users.

If your tokens expired, stop the server, run `npm.cmd run seed`, copy the new tokens, then run `npm.cmd run dev` again. Seeding revokes previous seeded-user tokens and invalidates their browser sessions. Existing accounts and ticket edits/deletions are preserved.

The dev command builds the React assets and serves them through the existing Express server. There is one server and one port; after editing frontend files, restart it to rebuild. `npm.cmd run build:web` also builds the website independently.

### Website checks

1. Sign in as an operator. Create a ticket, choose a customer account, enter its title/description, and submit. Open it and change its status.
2. Sign out and sign in as an analyst. Tickets are readable; creation, editing, deletion, and audit navigation are unavailable.
3. Sign in as an administrator. Inspect a request in Audit log, filter by tool/outcome, then delete a ticket using the confirmation step.
4. Run a terminal MCP demo, refresh the administrator audit view, and inspect those tool events alongside website events. Received website tool events have reason `web`; MCP tool events have reason `authenticated`.

The website displays only the signed-in organization's accounts, tickets, and audit events. Search/status filters apply to loaded tickets; load more for additional records. Audit filters and cursor pagination run on the server.

Browser sessions last at most eight hours and also stop working when the underlying token expires or is revoked. Session secrets are stored as hashes in the database and sent through HttpOnly, SameSite=Strict cookies. Access tokens are not stored in localStorage/sessionStorage. State-changing API requests require a session-bound CSRF value; foreign Origin headers are rejected. Cookies are intentionally not Secure on the local HTTP server; public HTTPS deployment requires production cookie/configuration work.

For a code explanation, see [the website walkthrough](docs/web-walkthrough.md).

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
- Seven tools exist: `get_account`, `list_tickets`, `get_ticket`, `create_ticket`, `update_ticket`, `delete_ticket`, and `generate_report`.
- Ticket writes use role-based scopes, organization isolation, transactional success auditing, and idempotency keys. The role is assigned by the server; clients cannot grant themselves permissions through tool arguments.
- The role-based ticket website and organization-scoped administrator audit inspector are implemented. This is a staff interface; customers do not have separate logins or a public submission form.
- Audit events are persisted but database-level append-only privileges, rate limiting, public deployment, and OAuth remain later milestones.
- Host/origin rejections happen before the authenticated MCP pipeline and are not currently persisted as audit events.
- Accounts are synthetic; do not use real customer data at this stage.

## Verification

`npm.cmd test` exercises a real MCP client over HTTP, permitted and cross-organization reads and writes, the role matrix, soft deletion, pagination, concurrent retries, changed-input retry conflicts, transaction rollback on audit failures, nonexistent records, invalid/expired/revoked credentials, strict inputs, malformed JSON, origin rejection, database persistence, credential exclusion from audit events, and the user-facing ticket demo. Tests use embedded PostgreSQL; the standalone PostgreSQL adapter is not integration-tested here.

The same command also tests web sign-in, cookie flags, CSRF, sessions, logout, role enforcement, organization-scoped account/audit queries, precise audit pagination, and failed-write rollback. `npm.cmd run test:web` builds the website and exercises the real operator/analyst/administrator browser flows at desktop and mobile sizes. It uses installed Chrome/Edge on Windows, or Playwright's installed Chromium elsewhere; set `BROWSER_PATH` to select another Chromium executable. Screenshots are saved to ignored `.qa/`.

## Interview explanation

“I am building a secure bridge between an AI assistant and a support system. My MCP server authenticates callers and enforces role and organization boundaries for account reads and ticket operations. A read-only user cannot delete a ticket, even by calling the tool directly. Writes and their success audit events commit together, and retry keys prevent duplicate effects. I test these boundaries through actual MCP requests.”
