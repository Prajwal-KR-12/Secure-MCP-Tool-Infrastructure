# Support workspace design

An operational staff interface for reading and resolving synthetic support tickets. A light surface fits a daylight desk workflow; a dark green sign-in panel establishes identity without distracting from the work.

## Tokens

| Token | Value | Use |
|---|---|---|
| Ink | `#213732` | Primary text |
| Muted | `#60736b` | Supporting text |
| Accent | `#194b42` | Primary actions, navigation |
| Background | `#f4f7f5` | Workspace surface |
| Paper | `#ffffff` | Lists, forms, tables |
| Line | `#dce5df` | Boundaries |
| Danger | `#a12f36` | Delete actions |
| Radius | `12px` | Content panels |

Typography uses Segoe UI/system sans, 16px body, 32px desktop page headings, 20px panel headings, 14px form labels. Monospace is reserved for record/request IDs. Statuses combine text and color.

## Layout and states

A 228px sidebar, profile header, and task content. Tickets open a side panel on wide screens; below 1150px the panel moves above the list. Below 700px navigation becomes horizontal and controls wrap. Forms use persistent labels, native inputs, visible focus rings, inline errors, and disabled pending states. Delete requires confirmation. Reduced-motion preferences remove transitions.

## Scope

No decorative imagery, metric totals, public branding, or customer self-service claims. The administrator audit view uses real database events. Screenshots were checked at 1440px and 390px widths; the real browser test covers ticket operations and audit inspection.
