## Why

The only ways to see what the agent is doing are Jira labels, one ticket at a time, and SQL against the service's database. Team members who hand tickets to the agent cannot see which tickets it picked up, where each one stands, or what it has cost, without asking whoever runs the service.

## What Changes

- A web dashboard, run as its own process, shows every ticket the service has picked up with its title, state, links to Jira and to the pull request, and what it cost.
- The dashboard shows overall spend: the current month against the monthly cap, the all-time total, and spend per day.
- The dashboard is read-only and has no login. Anyone who can reach it on the internal network can view it.
- The dashboard process holds no Jira, Azure DevOps or Claude credentials. It reads the database through a role that cannot write and cannot read run transcripts.
- The service records a ticket's title when it claims the ticket, so the dashboard can show it without calling Jira.
- The `jira-coding-agent` design listed a web UI or dashboard as a non-goal. This change reverses that for a read-only view; Jira labels and comments stay the only way to steer a ticket.

### Out of scope

- Login or per-user access.
- The live status of a pull request on Azure DevOps (active, completed, votes). An open pull request is shown as a link only.
- What a running agent is doing at the moment, and run transcripts.
- Actions from the dashboard (cancel, retry, re-queue).
- An indicator of whether the service process is alive.

## Capabilities

### New Capabilities

- `status-dashboard`: the read-only web view of picked tickets, their states and spend, how it is served, and what it may and may not expose.

### Modified Capabilities

- `ticket-intake`: the service records the ticket's title when it claims a ticket.

## Impact

- New `src/dashboard/` (entry point, settings, queries, page rendering, HTTP server) and an `npm run dashboard` script.
- `src/db/migrations.ts` (new migration adding the title column), `src/db/ticketStore.ts` and `src/pipeline/poller.ts` (title passed at claim), `src/service.ts` (the dashboard's settings file is hidden from agent commands).
- A second settings file for the dashboard, with its example file, and a `.gitignore` exception for the example.
- `README.md`: how to create the read-only database role, configure and start the dashboard.
- No new runtime dependency: the dashboard uses `node:http` and the existing `pg`.
- The `jira-coding-agent` change is not archived yet, so the `ticket-intake` requirement here is written as an addition to its capability.
