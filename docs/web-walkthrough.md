# How the website phase works

The React website is a second entry point into the existing support system. It does not replace the MCP server, and form submissions are HTTP API requests, not MCP messages.

```text
React form → web API → session and CSRF checks ─┐
                                               ├→ shared authorization, schemas, ticket logic → database
MCP client → MCP endpoint → bearer token check ─┘
```

## Sign-in

`web/main.tsx` displays an access-token field. The user pastes a current seeded token. `POST /api/login` in `src/web-api.ts` verifies it using the existing authentication function, creates a random browser session, stores its hash, and sets an HttpOnly session cookie. The response contains the user's identity and a CSRF value, never the access token.

The role is assigned by the server. Selecting or submitting a role cannot change permissions. An alpha operator remains an alpha operator.

On page reload, `/api/session` restores the identity from the cookie. Every API request joins the session to the underlying token and user, rechecking token revocation, token expiry, and session expiry. Logout deletes the session. The website uses a local HTTP cookie configuration; production HTTPS requires Secure cookies and deployment hardening.

## Raising a ticket

1. An operator clicks Create ticket.
2. The website fetches customer accounts filtered to that operator's organization.
3. The operator enters the problem's title and description.
4. The browser generates an idempotency key and calls `/api/tools/create_ticket`.
5. The server checks the session, CSRF value, `tickets:create` permission, and strict input schema.
6. Shared ticket code verifies the selected account belongs to the authenticated organization.
7. The new ticket, saved retry result, and success audit event commit together.
8. The website shows the created ticket and refreshes the list.

The same unchanged request keeps its retry key after an error. Changing the request generates a new key. The server generates the ticket ID, creator, organization, timestamps, and initial `open` status.

## Roles

Analysts inspect tickets and customer accounts. Operators can also create and update tickets. Administrators can additionally soft-delete tickets and inspect audit events. The interface hides unavailable actions, but the backend enforces permissions independently. Direct unauthorized API requests receive a rejection and are audited.

Deletion uses a visible confirmation step. It sets `deleted_at` instead of removing the row. Ticket reads and lists exclude deleted records.

## Audit inspector

Administrators query `/api/audit` with optional tool/outcome filters. Results are limited to their organization and paginated. Inspect opens all visible events for one request ID, ordered by an insertion sequence so tied timestamps do not scramble receipt, authorization, and completion. A request belonging to another organization returns Request not found.

Unauthenticated request events with no organization are intentionally not exposed in any organization's inspector. Global security-event administration is not part of this phase.

## Files

| File | Responsibility |
|---|---|
| `web/main.tsx` | React sign-in, role navigation, ticket forms, account list, audit inspector |
| `web/style.css` | Responsive layout, typography, statuses, focus, loading/error/empty states |
| `src/web-api.ts` | Browser sessions, CSRF, account and audit endpoints, shared tool entry point |
| `src/tools.ts` | Shared role checks, schemas, ticket operations, idempotency, transactional success audits |
| `src/app.ts` | Same-origin protections, security headers, web/static and MCP routes |
| `src/db.ts` | Non-destructive migrations for sessions and audit insertion sequence |
| `scripts/build-web.ts` | Builds React/CSS into `dist/web` |

## Verification

API tests cover sign-in, session secrets, CSRF rejection, role permissions, cross-organization access, audit filtering/pagination, session expiry/revocation/logout, and audit-failure rollback. Browser tests create and update as an operator, inspect read-only controls as an analyst, inspect and delete as an administrator, restore sessions after reload, and check mobile overflow. Tests use synthetic data and an ephemeral database, leaving the local seeded database untouched.

## Interview explanation

“I added a React interface to my secure MCP project. Staff sign in with a token that is exchanged for an HttpOnly browser session. Website requests and MCP calls use the same server-side permission checks and ticket logic. Operators can raise tickets, analysts have read-only access, and administrators can inspect request audits and soft-delete tickets. The database enforces organization boundaries in the queries, and writes cannot commit without their success audit.”
