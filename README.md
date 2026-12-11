# Jira coding agent

A service that picks up Jira tickets labelled `aiagent`, has a Claude agent implement them in the Flutter repository, and opens a pull request on Azure DevOps Server. The agent can ask the ticket's assignee a question through a ticket comment and continues when they answer.

The service is the deterministic part: it claims tickets, prepares a git worktree, runs the repository's checks, commits, pushes, opens the pull request, and writes labels and comments. The agent only reads and edits files and runs a short list of commands inside a sandbox. It never holds Jira or Azure DevOps credentials.

Requirements are in `openspec/specs/`, and the design decisions in `openspec/changes/archive/`.

## How a ticket moves

| Label on the ticket | Meaning |
|---|---|
| `aiagent` | Added by a person: the service may work on this ticket. It must have an assignee. |
| `ai-working` | The agent is working on it. |
| `ai-waiting` | The agent asked a question in a comment and waits for the assignee's reply. |
| `ai-pr-open` | A pull request is open; its link is in a comment. |
| `ai-failed` | The service gave up; the reason is in a comment. |

The service never changes a ticket's status or assignee.

## Requirements

- Node.js 24 and npm
- Postgres 15 or later (`docker compose up -d` starts one for local use)
- git, and the Flutter SDK the repository uses, with `flutter` and `dart` on `PATH` or configured
- `bloc` activated globally (`dart pub global activate bloc_tools`), as the repository's checks need it
- macOS or Linux. The agent's commands run in an OS sandbox (Seatbelt on macOS, bubblewrap on Linux; on Linux install `bubblewrap` and `socat`). If the sandbox cannot start, runs are refused.

## Setup

```sh
npm ci
docker compose up -d                # local Postgres on 127.0.0.1:5433
git clone <Azure DevOps repository URL> /path/to/service/clone
cp .env.example .env                # then fill it in
npm run build
npm start
```

The clone is the service's own. Do not work in it: before every new ticket the service resets it to the base branch. Its `origin` must be the Azure DevOps URL, since the service fetches from and pushes to `origin`.

Database tables are created on start.

## Configuration

All settings are environment variables; `npm start` reads `.env`. `.env.example` lists every one. A missing or invalid setting stops the start with a message that names the setting.

### Required

| Setting | Meaning |
|---|---|
| `DATABASE_URL` | Postgres connection URL. |
| `ANTHROPIC_API_KEY` | Claude API key. Use one dedicated to this service with its own spend limit. |
| `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN` | Jira Cloud site and the account the service acts as. |
| `ADO_BASE_URL`, `ADO_COLLECTION`, `ADO_PROJECT`, `ADO_REPOSITORY`, `ADO_TOKEN` | Azure DevOps Server address, where the repository is, and a personal access token. |
| `REPO_PATH` | Absolute path of the service's clone. |
| `WORKTREE_DIR` | Absolute path under which one worktree per ticket is created. No directory on the path may start with a dot. |
| `SESSION_DIR` | Absolute path where agent sessions are kept. A waiting ticket needs its session to continue with full context, so keep this directory when moving the service. |
| `SANDBOX_WRITABLE_DIRS` | Directories outside the worktree that agent commands may write. Flutter needs the pub cache (`~/.pub-cache` unless `PUB_CACHE` is set) and the SDK's `bin/cache`. Without them `flutter` and `dart` fail inside the sandbox. |

### Optional

| Setting | Default | Meaning |
|---|---|---|
| `AGENT_MODEL` | `claude-sonnet-5-5` | Model the agent runs on. |
| `JIRA_TRIGGER_LABEL` | `aiagent` | Label that makes a ticket eligible. |
| `JIRA_JQL` | `labels = "<trigger>" ORDER BY created ASC` | Search for candidate tickets. Narrow it to a project if needed. |
| `ADO_API_VERSION` | `7.0` | REST version (Azure DevOps Server 2022). |
| `BASE_BRANCH` | `main` | Branch that work starts from and pull requests target. |
| `BRANCH_PATTERN` | `ai/<KEY>` | Branch per ticket. |
| `BOT_NAME`, `BOT_EMAIL` | `AI Coding Agent`, `ai-coding-agent@noreply.invalid` | Author of the service's commits. |
| `FLUTTER_BIN`, `DART_BIN` | `flutter`, `dart` | Executables; absolute paths if not on `PATH`. |
| `CONCURRENCY` | `1` | Tickets worked on at once. Waiting tickets do not count. |
| `TICKET_COST_CAP_USD` | `10` | Most one ticket may cost between being claimed and its pull request or failure. |
| `MONTHLY_COST_CAP_USD` | `200` | Most all tickets together may cost in a calendar month. |
| `BUDGET_TIME_ZONE` | `UTC` | Time zone in which the month starts. |
| `RUN_TIMEOUT_MINUTES` | `60` | Longest a single agent run may take. |
| `FIX_ROUNDS` | `3` | How often the agent may try to fix failing checks. |
| `POLL_INTERVAL_SECONDS` | `60` | How often Jira is polled. |
| `COMMAND_ALLOWLIST` | see below | Command prefixes the agent may run. |
| `GATE_COMMANDS` | see below | Checks the service runs before delivering. |
| `PROTECTED_PATHS` | see below | Paths the agent may not change. |
| `SANDBOX_ALLOWED_HOSTS` | none | Hosts agent commands may reach. |
| `SANDBOX_DENY_READ` | none | Extra paths agent commands may not read. |

Lists take commas or new lines. Setting a list replaces its default.

## What the agent may do

There are four independent layers. Each holds if another is misconfigured.

1. **Sandbox.** Every command the agent starts runs in an OS sandbox. It can write only to the ticket's worktree and `SANDBOX_WRITABLE_DIRS`. It has no network except the hosts in `SANDBOX_ALLOWED_HOSTS` (none by default; binding to loopback is allowed because `flutter test` needs it). It cannot read the service's `.env`, the dashboard's `.env.dashboard`, `~/.ssh`, `~/.aws`, `~/.netrc`, `~/.git-credentials`, `~/.config/gh`, or `~/.azure`.
2. **No credentials.** The agent's environment holds `PATH`, `HOME`, the Claude API key, and the session directory, nothing else. Jira and Azure DevOps tokens exist only in the service process.
3. **Deny by default.** A tool call is allowed only if the service's policy allows it; nothing is ever deferred to a person, and the repository's own `.claude/settings.json` cannot widen it. The agent has the file tools (confined to the worktree), the shell, and a tool to ask the assignee a question. It has no web access.
4. **The service delivers.** The agent cannot commit or push. The service checks the changes against the protected paths, runs the checks itself, and only then commits and pushes, with git hooks disabled.

**Shell commands.** One command at a time, starting with an allowed prefix, optionally after `cd <directory inside the worktree> &&`. Pipes, redirection, chaining, and substitution are refused. Defaults:

```
flutter analyze            dart analyze        dart format      dart fix
flutter test --no-pub      dart test           dart run build_runner
flutter pub get --offline
bloc lint                  tool/test.sh        tool/verify_tokens.sh
tool/verify_strings.sh     tool/verify_conventions.sh
git status                 git diff            git log
```

The agent cannot fetch packages: the service runs `flutter pub get` once when it creates the worktree. `flutter pub get --offline` is allowed in exactly that form, for the one dependency change described below.

**Protected paths.** A change to any of these fails the ticket and nothing is pushed. Patterns are relative to the repository root; `*` matches within a directory, `**` across directories. Defaults:

```
.azuredevops/**   .github/**   .claude/**   CLAUDE.md   hooks/**   tool/**
analysis_options.yaml          **/fastlane/**           **/Gemfile*
apps/*/android/**/*.gradle*    apps/*/android/gradle.properties
**/*.xcodeproj/**              **/*.entitlements
**/google-services.json        **/GoogleService-Info.plist
apps/*/config/**               apps/*/scripts/**
**/pubspec.yaml                pubspec.lock
```

**Dependencies.** One change to a `pubspec.yaml` is accepted: adding a dependency on another package of the same pub workspace to a member's `pubspec.yaml`, as a new `name: version` line under `dependencies:` or `dev_dependencies:`, with that package's version or `any`. It adds no code that is not already in the repository. Anything else fails the ticket: a package from outside the workspace, a changed or removed line, a `path:` or `git:` dependency, a new `pubspec.yaml`, the root `pubspec.yaml`, or `pubspec.lock`. Workspace packages are read from the last commit, so the agent cannot declare one and then depend on it. When such a change is present, the service resolves dependencies itself, offline, before its checks. If you set `COMMAND_ALLOWLIST` yourself, include `flutter pub get --offline`, or the agent can add the dependency but not test against it.

Files that `flutter pub get` changes when the worktree is created (the lock file, generated iOS configuration) are recorded and left out of the commit unless the agent changes them further.

**Checks before delivery.** The service runs these in the worktree and gives failures back to the agent to fix, up to `FIX_ROUNDS` times. They mirror the repository's pre-commit hook. The full test suite is left to the pull request's build validation.

```
dart analyze               flutter analyze            bloc lint apps packages
tool/verify_tokens.sh      tool/verify_strings.sh     tool/verify_conventions.sh
```

### Changing what is allowed

Each list setting replaces its default, so to extend a list, repeat the defaults above and add to them.

- **Another command for the agent:** add its prefix to `COMMAND_ALLOWLIST`. A prefix allows every argument after it, so allow `dart run build_runner`, not `dart run`. Do not add commands that can run arbitrary code or reach the network (`sh`, `python3`, `curl`, `flutter pub`, `git push`); the sandbox would still confine them, but the allowlist exists so the agent stays on reviewed tooling.
- **Another check before delivery:** add the command to `GATE_COMMANDS`. It runs from the worktree root, without a shell and with no input, and must exit non-zero on failure.
- **Another protected path:** add a pattern to `PROTECTED_PATHS`. Removing a default pattern lets the agent change those files and have the change pushed.
- **A directory a tool must write to:** add it to `SANDBOX_WRITABLE_DIRS`. Never add the clone, the session directory, or the service's own directory.
- **Network for the agent's commands:** add host names to `SANDBOX_ALLOWED_HOSTS` (`*.example.com` is accepted). Leave it empty unless a tool cannot work without it; with a host allowed, code the agent wrote can send data there.
- **Something else to hide:** add paths to `SANDBOX_DENY_READ`.

Restart the service after changing `.env`.

## Operations

### Accounts and tokens

- **Jira Cloud.** Create an API token for the account the service acts as at <https://id.atlassian.com/manage-profile/security/api-tokens> and put the account's email and the token in `JIRA_EMAIL` and `JIRA_API_TOKEN`. The account needs to browse the project, add comments, and edit issues (labels). Tokens expire (one year at most); when one does, the service logs `401` errors from Jira and stops making progress until `.env` has a new token and the service is restarted. Put the expiry date in a calendar.
- **A shared account is supported.** The service recognises its own comments by their id, not by their author, so it may run with a developer's token even on that developer's own tickets. Its comments start with "Automated comment from the AI coding agent".
- **Azure DevOps Server.** Create a personal access token for a service account (User settings, Personal access tokens) with scope **Code: Read & write**. That covers fetching, pushing, and creating pull requests. The account needs Contribute, Create branch, and Contribute to pull requests on the repository. Pull requests and pushes appear under this account; commits are authored as `BOT_NAME`.
- **Claude API.** Use a key in its own workspace with a spend limit, as a backstop to `MONTHLY_COST_CAP_USD`.

### Where to run it

Run the service as its own OS user, with a home directory that holds no personal credentials, and give that user the clone, the worktree directory, and the session directory. The sandbox denies the agent the usual credential files, but a dedicated user means there is nothing there to protect. Run a single instance.

The Flutter SDK is shared by the service and the agent, and the agent's commands can write to its `bin/cache`. That is accepted for the current local setup; on a server, give the service an SDK that nothing else uses.

### Steering a ticket with labels

| To | Do this |
|---|---|
| Start work | Assign the ticket and add `aiagent`. |
| Answer a question | The assignee replies in a comment. Comments from others are passed to the agent but do not wake it. |
| Cancel | Remove `aiagent` while the ticket is `ai-working` or `ai-waiting`. The run stops, unfinished work is pushed to the ticket's branch, and no pull request is opened. |
| Retry after a failure | Remove `ai-failed`. The agent starts a new session, continuing from the ticket's branch if it exists. Delete the branch first for a clean start. |
| Request changes after the pull request | Write what should change in a ticket comment, then remove `ai-pr-open`. The agent continues in the same session and pushes to the same pull request. |

Removing `ai-working` or `ai-waiting` by hand does nothing: the service puts it back. A retry or a change request starts a fresh per-ticket budget; the monthly budget is not affected by either.

Polling takes up to `POLL_INTERVAL_SECONDS` to notice a change.

### Limits

When the month's spend reaches `MONTHLY_COST_CAP_USD`, the service stops claiming and resuming tickets and logs a warning on every poll; tickets stay as they are and are picked up when the next month starts or the cap is raised. A run that reaches the per-ticket cap, the monthly cap, or the timeout is stopped and the ticket fails with the reason and the amount spent in a comment.

### Stopping and restarting

`SIGTERM` (or Ctrl-C) stops running agents without failing their tickets. They stay `ai-working` and continue in the same session and worktree on the next start. The same happens after a crash.

### Looking at what the agent did

Every run is stored with its cost and its full transcript.

```sh
psql "$DATABASE_URL"
```

```sql
-- State, cost, and pull request of a ticket
SELECT key, state, cost_usd, fix_rounds_used, pr_url, failure_reason FROM tickets WHERE key = 'THUB-123';

-- Its runs
SELECT id, started_at, ended_at - started_at AS duration, outcome, cost_usd FROM runs WHERE ticket_key = 'THUB-123' ORDER BY started_at;

-- What the agent did in one run: every tool call, in order
SELECT block->>'name' AS tool, block->'input' AS input
FROM runs, jsonb_array_elements(transcript) AS message, jsonb_array_elements(message->'message'->'content') AS block
WHERE id = 42 AND message->>'type' = 'assistant' AND block->>'type' = 'tool_use';

-- This month's spend (UTC)
SELECT sum(cost_usd) FROM runs WHERE started_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
```

Logs are JSON lines on standard output with a `ticket` field; `npm start | npx pino-pretty` makes them readable.

## Dashboard

A read-only web page that shows every ticket the service has picked up, with its title, state, links to Jira and to the pull request, and what it cost, plus the spend of the month against the cap, of all time, and per day. It is a separate process: it runs whether or not the service does, and it needs none of the service's credentials.

**It has no login.** Anyone who can reach its address sees ticket keys, titles, states, the first line of failure reasons, and spend. It shows no run transcripts and no output of the repository's checks, and it offers no actions; a ticket is still steered with labels.

### Database role

Give the dashboard a role that can only read, and that cannot read the `transcript` column of `runs`, which holds the repository's code. Run once, as the database's owner, with a password of your own:

```sql
CREATE ROLE agent_dashboard LOGIN PASSWORD 'change-me';
GRANT CONNECT ON DATABASE jira_coding_agent TO agent_dashboard;
GRANT USAGE ON SCHEMA public TO agent_dashboard;
GRANT SELECT ON tickets TO agent_dashboard;
GRANT SELECT (id, ticket_key, started_at, ended_at, outcome, cost_usd) ON runs TO agent_dashboard;
```

With the local Postgres from `docker compose`: `psql postgres://agent:agent@127.0.0.1:5433/jira_coding_agent`.

### Settings and start

The dashboard reads `.env.dashboard`, never the service's `.env`. The service hides both files from the agent's commands.

```sh
cp .env.dashboard.example .env.dashboard   # then fill it in
npm run build
npm run dashboard
```

| Setting | Default | Meaning |
|---|---|---|
| `DASHBOARD_DATABASE_URL` | required | Postgres connection URL of the read-only role. |
| `JIRA_BASE_URL` | required | Jira site, for links to tickets. |
| `DASHBOARD_HOST` | `127.0.0.1` | Address to listen on. The default serves this machine only; `0.0.0.0` serves everyone who can reach the machine. |
| `DASHBOARD_PORT` | `8787` | Port to listen on. |
| `MONTHLY_COST_CAP_USD` | `200` | Shown next to the month's spend. |
| `TICKET_COST_CAP_USD` | `10` | Shown next to the spend of a ticket that is being worked on or waiting. |
| `BUDGET_TIME_ZONE` | `UTC` | Time zone in which days and months start. |

Give the last three the same values as in the service's `.env`. The dashboard only displays the caps; if they differ, the page shows the wrong limit while the service enforces its own. The spend figures come from the database and are the same ones the service's budget uses.

Start the service at least once before the dashboard after upgrading: the service creates the database structure, and until then the dashboard answers with a page saying so.

### What the page shows

- **Tickets**, most recently changed first, at most 200 per view; the counts at the top filter by state. A ticket's title is recorded when the service claims it, so a rename in Jira shows after the next retry or change request, and tickets claimed before titles were recorded show their key alone until then.
- **Spend per ticket** is the total of all its runs, including one in progress. For a ticket that is being worked on or waiting, the spend since it was last claimed is shown against the per-ticket cap.
- **A run counts towards the day and month in which it started.**
- The page reloads itself every 30 seconds. It cannot tell whether the service is running: a stopped service looks like a quiet one.

The dashboard serves plain HTTP. Put a reverse proxy in front of it if the network requires TLS or access control.

## Development

```sh
npm test            # unit and integration tests; needs the local Postgres
npm run typecheck
npm run lint
```

Tests that run the real agent call the Claude API and are skipped unless asked for:

```sh
RUN_AGENT_TESTS=1 node --env-file=.env node_modules/.bin/vitest run test/integration
```

`docs/sdk-notes.md` records what the service relies on in the Claude Agent SDK, and `docs/skeleton-findings.md` what was observed against the real Jira, Azure DevOps, and repository.
