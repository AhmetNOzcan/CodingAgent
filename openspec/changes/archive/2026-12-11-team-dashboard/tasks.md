# Tasks

## 1. Ticket title in the service

- [x] 1.1 Add migration `002_ticket_summary` (nullable `summary text` on `tickets`) and the `summary` field on `Ticket`; verify with a database test that a fresh schema and a schema at `001_init` both end with the column and existing rows have `NULL`
- [x] 1.2 Pass the title to `TicketStore.claim` and write it on insert and on every re-claim, and have the poller pass the title from the search result; verify with database tests for a new claim and a re-claim with a changed title, and a pipeline test that a claimed ticket has its title recorded

## 2. Dashboard settings

- [x] 2.1 Add the dashboard's settings loader in `src/dashboard/` (the settings in design.md, same error style as the service) without importing `loadConfig`; verify with unit tests for defaults, a missing required setting named in the message, an invalid port, and that it loads with no Jira, Azure DevOps or Claude credential present
- [x] 2.2 Add `.env.dashboard.example`, the `.gitignore` exception for it, and the `npm run dashboard` script; verify `git check-ignore` reports `.env.dashboard` as ignored and the example as not ignored
- [x] 2.3 Hide `.env.dashboard` from agent commands next to the service's `.env`; verify with a test on the built sandbox settings, including that a file that does not exist causes no error

## 3. Dashboard data

- [x] 3.1 Add the snapshot queries (ticket list with per-ticket run totals and open run, counts per state, month, all-time total, 30 days in the budget time zone) with explicit columns and a statement timeout; verify with database tests covering a retried ticket's total, a run in progress, a day without runs, a month boundary in a non-UTC time zone, the state filter and the 200-ticket limit
- [x] 3.2 Verify the queries under a restricted role: a database test that creates a role with the grants from design.md, runs the snapshot through it, and checks that selecting `runs.transcript` and any write are refused for that role

## 4. Dashboard page and server

- [x] 4.1 Add the page rendering as a pure function of the snapshot (header, state counts as filters, ticket table, spend per day, shortened failure reason, empty state, truncation notice); verify with unit tests that markup in a title is escaped, a non-web pull request link is not rendered as a link, check output is absent from a failed ticket's row, and a ticket without a title shows its key
- [x] 4.2 Add the HTTP server and entry point (`GET`/`HEAD` on `/` with `?state=`, 404 and 405 otherwise, response headers, the 5-second snapshot reuse, the 503 pages for an unreachable database and a missing column, logging); verify with tests against a server on an ephemeral port for each of those cases, including that the process keeps answering after a database error
- [x] 4.3 Document the dashboard in `README.md` (creating the read-only role, the settings and that the caps must match the service's, starting it, that it has no login and what it exposes) and add the commands to `CLAUDE.md`; verify the role statements by running them against the local database and starting the dashboard with that role

## 5. Verification

- [x] 5.1 Run typecheck, lint, all tests and `openspec validate team-dashboard --strict`
- [x] 5.2 Start the service and the dashboard against the local database, open the page from a second machine on the network, and check a working ticket, a failed ticket, the month's spend against `SELECT sum(cost_usd) FROM runs` for the month, and that the page works while the service is stopped
