# Secure MCP Tool Server

An independent personal project: give an AI client typed business tools while the server enforces access. Milestone one implements `get_account`, hashed bearer tokens, organization isolation, strict schemas, and database-backed audit events.

## Run locally

Requires Node.js 22 or newer. In PowerShell use `npm.cmd` if execution policy blocks `npm.ps1`.

```powershell
npm.cmd install
npm.cmd run check
npm.cmd test
npm.cmd run seed
npm.cmd run dev
```

The seed command prints two random local demonstration tokens, valid for 24 hours. Reseeding revokes previous demonstration tokens. In another terminal, paste the **alpha** token:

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
4. Validate tool inputs and check the role's `accounts:read` permission.
5. Record authorization before querying business data.
6. Query by both account ID and the authenticated organization ID.
7. Validate the output and persist the outcome before returning it.

If audit persistence fails, execution fails closed. If the database itself is unavailable, a failed request cannot be recorded there. Received events without a terminal event indicate interrupted or incomplete requests.

## Current boundary

- Uses the official MCP SDK's stateless Streamable HTTP transport and scripted client. The dependency lockfile pins the tested versions.
- Authentication is a custom local bearer-token setup, not an OAuth implementation. No public deployment or universal client compatibility is claimed.
- One read tool exists. Unknown tools, including deletion, are rejected. This does **not** yet prove a permission boundary for an implemented write tool.
- Audit events are persisted but database-level append-only privileges, rate limiting, the inspector, write tools, idempotency, and OAuth remain later milestones.
- Host/origin rejections happen before the authenticated MCP pipeline and are not currently persisted as audit events.
- Accounts are synthetic; do not use real customer data at this stage.

## Verification

`npm.cmd test` exercises a real MCP client over HTTP, permitted and cross-organization reads, nonexistent records, invalid/expired/revoked credentials, strict input checks, unknown tools, audit outages, malformed JSON, origin rejection, and credential exclusion from audit events.

## Interview explanation

“I am building a secure bridge between an AI assistant and a support system. My first milestone exposes one MCP tool. The server authenticates callers, restricts account access to their organization, validates inputs and outputs, and records decisions. I test security by making requests directly, so access control does not depend on what the AI chooses to do.”
