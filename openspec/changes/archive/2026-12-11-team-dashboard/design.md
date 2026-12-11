## Context

Everything the dashboard needs is already in Postgres, with two exceptions:

- `tickets` holds state, branch, pull request link, cost since the last claim, fix rounds used, failure reason and timestamps, but not the ticket's title.
- `runs` holds one row per agent run with start, end, outcome and cost. The cost of a run in progress is updated while it runs. `tickets.cost_usd` is reset to zero on every retry, re-queue or reclaim, so it is not what a ticket cost in total.

The service has no HTTP server and its settings loader (`loadConfig`) requires every Jira, Azure DevOps and Claude setting. `runs.transcript` contains the repository's code, and `tickets.failure_reason` can contain up to 3,000 characters of check output per failing command.

The dashboard has no login (see proposal.md), so what it can reach is limited by construction instead.

## Goals / Non-Goals

**Goals:** one page a team member can open and understand without explanation; a network-facing process that holds nothing worth taking; no new runtime dependency; no change to how the service works beyond recording the title.

**Non-Goals:** a JSON API, client-side scripting, TLS, a build step for assets, pagination beyond a fixed limit.

## Decisions

### A second entry point in the same package

The dashboard lives in `src/dashboard/` and is built by the same `tsc` run into `dist/dashboard/index.js`. `npm run dashboard` starts it. It shares the repository, the `pg` dependency and the test setup, and nothing at run time: it imports neither `loadConfig` nor the stores.

*Alternatives considered:* serving the page from the service process was rejected because the listener would then sit in the process that holds every credential, and the page would go down with the service. Grafana or Metabase on the database was rejected because it is a second system to operate and the caps would be hard-coded in saved queries.

### Its own settings and its own settings file

The dashboard reads `.env.dashboard`, not `.env`, so the service's secrets are never in its environment. Its loader (zod, same error style as the service: the message names the setting, values are never printed) accepts:

| Setting | Default | Meaning |
|---|---|---|
| `DASHBOARD_DATABASE_URL` | required | Connection URL of the read-only role. |
| `JIRA_BASE_URL` | required | For links to tickets. Not a secret. |
| `DASHBOARD_HOST` | `127.0.0.1` | Address to listen on. |
| `DASHBOARD_PORT` | `8787` | Port to listen on. |
| `MONTHLY_COST_CAP_USD` | `200` | Shown next to the month's spend. |
| `TICKET_COST_CAP_USD` | `10` | Shown next to a working ticket's spend. |
| `BUDGET_TIME_ZONE` | `UTC` | Where days and months start. |

The last three have the same names and defaults as the service's settings and must be given the same values. The default host is loopback so that starting the dashboard never exposes it by accident; `.env.dashboard.example` sets `DASHBOARD_HOST=0.0.0.0`, which is what a team deployment needs.

`.gitignore` ignores `.env.*`, so it gets an exception for `.env.dashboard.example`. The service adds `.env.dashboard` to the files hidden from agent commands, next to its own `.env`.

*Alternative considered:* having the service write its caps to a table the dashboard reads. Rejected for now: it adds a table and a write path to the service to save three settings.

### A read-only database role without the transcript column

The README gives the statements to create the role:

```sql
CREATE ROLE agent_dashboard LOGIN PASSWORD '...';
GRANT CONNECT ON DATABASE jira_coding_agent TO agent_dashboard;
GRANT USAGE ON SCHEMA public TO agent_dashboard;
GRANT SELECT ON tickets TO agent_dashboard;
GRANT SELECT (id, ticket_key, started_at, ended_at, outcome, cost_usd) ON runs TO agent_dashboard;
```

The dashboard's queries name their columns and never select `runs.transcript`, so they work under this role. The role is created by hand and not by a migration, because role names and passwords belong to the deployment. For local development the service's own URL works too.

The dashboard never runs migrations. If a query fails because the `summary` column is missing, the error page says the upgraded service must be started first.

### The service records the title at claim

Migration `002_ticket_summary` adds a nullable `summary text` column to `tickets`. `TicketStore.claim` takes the title and writes it on insert and on every re-claim; the poller already has it from the Jira search result. Existing rows stay `NULL` until they are claimed again, and the dashboard shows their key alone.

*Alternative considered:* the dashboard asking Jira for titles. Rejected: it would put a Jira token in the network-facing process.

### One server-rendered page, no script

`node:http` serves `GET /` (and `HEAD`), with an optional `?state=` filter. Other paths get 404, other methods 405. The page is an HTML string built by a pure function from a data snapshot, with inline CSS, no JavaScript, and `<meta http-equiv="refresh" content="30">`. Responses carry `Cache-Control: no-store` and a `Content-Security-Policy` that allows inline styles and nothing else.

Every stored value goes through one HTML-escaping function. The pull request link is rendered as a link only if it parses as an `http:` or `https:` URL. The Jira link is built from `JIRA_BASE_URL` and the URL-encoded key.

The page has three parts: a header with the month's spend against the cap, the all-time total and the time the data was read; the ticket table with state counts that act as filters; and spend per day for the last 30 days as a plain row of bars drawn with CSS.

### What the queries compute

- **Tickets:** `tickets` left-joined to per-ticket aggregates of `runs` (sum of cost, number of runs, start of the open run), ordered by `updated_at` descending, limited to 200. Counts per state come from a separate `GROUP BY`, so they are not affected by the filter or the limit.
- **Total per ticket:** sum of `runs.cost_usd` for the ticket. **Against the cap:** `tickets.cost_usd`, for `WORKING` and `WAITING` tickets only.
- **Month:** the same expression the service uses for its budget (`started_at` at or after the start of the month in `BUDGET_TIME_ZONE`), so the dashboard and the service agree on the figure.
- **Per day:** `generate_series` over the last 30 days in `BUDGET_TIME_ZONE`, left-joined to runs by the day they started, so days without runs appear as zero.
- **Failure reason:** the first line of `failure_reason`, cut to 200 characters, done in the rendering code.

The snapshot is read with a small connection pool and a statement timeout of 5 seconds, and is reused for 5 seconds, so many open tabs or a client that reloads in a loop cannot load the database.

### Errors

A failed snapshot gives a 503 page with a fixed sentence (database unreachable, or structure missing). The underlying error goes to the log (pino, JSON lines, as in the service) and never to the page. The process keeps running and the next request tries again.

## Risks / Trade-offs

- **No login** → Anyone on the network sees ticket keys, titles, states and spend. Accepted for now. What they can reach is limited by the read-only role, the missing transcript grant, the shortened failure reasons and the absence of any action. The default host is loopback, so exposure is a deliberate setting.
- **Caps configured twice** → If the dashboard's caps differ from the service's, the page shows the wrong limit while the service enforces the right one. The README says to keep them equal; the spend figures themselves cannot drift because they come from the database.
- **Plain HTTP** → Traffic is readable on the internal network. It carries nothing that is not on the page. A reverse proxy can add TLS later without changing the dashboard.
- **Titles can be stale** → A rename in Jira shows only after the next claim. Accepted; the key links to Jira.
- **The agent may be able to reach the dashboard** → The sandbox allows binding to loopback, and whether agent commands can also connect to a loopback port has not been established. The page is read-only and shows nothing that would help an agent leave its sandbox, so this is accepted without further work.
- **Dashboard cannot tell whether the service is alive** → A stopped service looks like a quiet one. The "last changed" times are the only hint. Left out on purpose; a heartbeat can be added later.

## Migration Plan

1. Deploy and restart the service. The migration adds the column; nothing else changes for it.
2. Create the read-only role with the statements above.
3. Copy `.env.dashboard.example` to `.env.dashboard`, fill it in, and run `npm run dashboard`.

Rollback: stop the dashboard. The `summary` column and the role are harmless if left in place.
