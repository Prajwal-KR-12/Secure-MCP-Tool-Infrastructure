# Product

## Platform
Web, served locally from the existing MCP server.

## Users and purpose
An independent personal project demonstrating secure AI tool access. Analysts inspect accounts and tickets; operators also create and update support tickets on behalf of customers; administrators additionally soft-delete tickets and inspect organization audit events. Customers do not have logins in this phase.

## Stack and constraints
User-approved TypeScript, React, PostgreSQL/PGlite, and the official MCP SDK. The website and MCP endpoint share ticket logic and server-owned role/organization authorization. Synthetic data only. No Brainreef branding. Local-first; public hosting and OAuth are outside this phase.

## Workflow
Sign in with a current seeded token. A server-side browser session replaces direct browser use of the token. View accounts, inspect or raise tickets, change status, and inspect audit events according to role. A terminal MCP client remains supported.

## Design assumptions
No visual branding was supplied. Use a restrained daylight staff workspace with legible text, visible action states, responsive layouts, and keyboard-accessible controls. The existing confirmed functional scope is the authority for this build.
