# Ticket status reports

`generate_report` is the seventh MCP tool. It summarizes the authenticated organization's tickets. It is read-only and requires `reports:read`, which all three staff roles have.

## Try it

Restart the project server so it registers the new tool, and restart any existing AI chat so it discovers the new catalogue. Existing current tokens work; reseeding is unnecessary.

With the server running, use the terminal where your real `MCP_TOKEN` is set:

```powershell
npm.cmd run chat
```

Ask:

```text
Generate my ticket status report.
```

Expected tool trace:

```text
MCP generate_report → succeeded
```

The model then explains the returned counts. To see the exact structured output without using the model:

```powershell
npm.cmd run demo:report
```

Example output (illustrative counts; your database determines the actual numbers):

```json
{
  "report": {
    "reportType": "ticket_status",
    "organizationId": "alpha",
    "totalTickets": 3,
    "byStatus": {
      "open": 1,
      "in_progress": 1,
      "resolved": 1
    }
  }
}
```

`totalTickets` includes resolved tickets, but excludes soft-deleted tickets. An empty organization gets zero for every count. This is the full organization summary, independent of ticket-list pagination.

## How it was built

1. `src/security.ts` grants `reports:read` to analysts, operators, and administrators. Unknown roles remain denied.
2. `src/tools.ts` defines the report input, output, and SQL operation in the existing tool catalogue. Only the predefined `ticket_status` report is accepted; it is also the default when input is `{}`.
3. The shared authorization function checks permission and validates input. Clients cannot supply a different organization or arbitrary SQL.
4. One SQL aggregate statement counts each status, with `organization_id = authenticated identity` and `deleted_at IS NULL`. A single statement keeps the total and status counts on the same database snapshot.
5. The output schema validates nonnegative integers, rejects unknown fields, and requires the status counts to add up to the total.
6. The shared execution pipeline persists the success audit before returning the report. An audit failure cannot return a successful report.
7. Existing MCP registration automatically exposes the new tool. The AI client discovers its description/schema; no hardcoded prompt-to-report mapping was added.

## Website and audit

The report also works through authenticated `POST /api/tools/generate_report` with the existing browser-session and CSRF checks. This phase does not add a report screen. Administrators can select `generate_report` in the existing audit tool filter and inspect the call's receipt, authorization, and result events.

## Tests

Report fixtures deliberately contain different alpha/beta counts and a deleted ticket. Tests verify all three roles, organization isolation, deleted-ticket exclusion, empty reports, rejected organization/SQL overrides, denied unknown roles, the web API, audit filtering, missing credentials, and audit outages. The live model test checks selection of `generate_report` and validates its structured result against the isolated fixture.

## Explain it in an interview

“I added a read-only reporting tool to my MCP catalogue. It runs a database aggregation restricted to the authenticated organization and returns a validated status summary. The AI explains those counts rather than calculating them from a limited page of tickets. The server checks report permission and audits the operation before returning a result.”
