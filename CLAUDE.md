# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Node/TypeScript service that polls Jira for tickets labelled `aiagent`, runs a sandboxed Claude agent (Claude Agent SDK) in a git worktree of a separate Flutter repository, and opens a pull request on Azure DevOps Server. The README covers configuration, the label workflow, and operations; `openspec/changes/*/design.md` and `specs/` hold the design decisions and requirements.

Two different repositories are in play: this one (the service) and the Flutter repository the agent works on (`REPO_PATH`, a clone the service owns). Flutter-specific defaults in `src/config.ts` (command allowlist, gate commands, protected paths) describe that other repository.

## Commands

```sh
npm ci
docker compose up -d      # Postgres on 127.0.0.1:5433; tests need it
npm run build             # tsc -p tsconfig.build.json -> dist/
npm start                 # runs dist/index.js with .env; build first
npm run dashboard         # runs dist/dashboard/index.js with .env.dashboard; build first
npm run typecheck         # covers src, test, and scripts
npm run lint
npm test                  # vitest run

npx vitest run test/pipeline.test.ts              # one file
npx vitest run test/pipeline.test.ts -t "cancel"  # tests matching a name
```

Tests that run the real agent call the Claude API and are skipped unless asked for:

```sh
RUN_AGENT_TESTS=1 node --env-file=.env node_modules/.bin/vitest run test/integration
```

Debug helpers in `scripts/debug/` (`run-once.mjs` and others) import from `dist/`, so they need `npm run build` first. `scripts/probes/sdk-probes.ts` and `scripts/skeleton/` make real calls to the Claude API, Jira, and Azure DevOps.

## Architecture

The split that shapes everything: **the service is deterministic and holds all credentials; the agent only reads and edits files and runs allowlisted commands in a sandbox.** The agent never commits, pushes, or talks to Jira or Azure DevOps. Keep that boundary when changing code.

### Flow

`src/index.ts` → `startService` (`src/service.ts`) migrates the database, builds the `Services` object, then starts the `Poller`.

- **`Poller`** (`src/pipeline/poller.ts`): each tick reconciles Jira labels with the database (cancelling tickets whose trigger label was removed, restoring state labels), checks the monthly budget, resumes `WAITING` tickets the assignee has answered, then claims eligible tickets. It never runs agent work itself; it calls `pipeline.start(key, kind)`.
- **`Pipeline`** (`src/pipeline/pipeline.ts`): takes a ticket that is already `WORKING` in the database through workspace preparation, the agent run, and delivery, ending in a pull request, a question, or a failure. `WorkKind` (`new`, `retry`, `requeue`, `reclaim`, `resume`, `recover`) decides which prompt the run gets.
- **`runForTicket`** (`src/agent/ticketRun.ts`): wraps one agent run with its bookkeeping: the run row and transcript, session id, cost, the per-run budget (smaller of what is left of the ticket cap and the monthly cap), and a seeded replacement session when the stored session file is gone.
- **`AgentRunner`** (`src/agent/runner.ts`): the only place that calls the SDK. Returns a `RunEnd` (`finished`, `not_doable`, `question`, `stopped`, `error`), taken from the structured output and the `ask_human` tool, never inferred from prose.
- **`deliver`** (`src/pipeline/delivery.ts`): protected-path check → gate commands, with fix rounds that resume the agent → check again → commit and push by the service → find or create the pull request → ticket comment, label, worktree removal.

### Dashboard

`src/dashboard/` is a second entry point: a read-only web page over the same database, run as its own process with its own settings file (`.env.dashboard`) and no login. It must stay free of the service's credentials, so it does not import `loadConfig` or the stores; it shares only types. Its queries (`queries.ts`) name their columns and never select `runs.transcript`, because its database role is not granted that column. `render.ts` builds the page as a pure function of one snapshot, and every stored value goes through `escapeHtml`. It never runs migrations; the service owns the schema.

### State

Postgres is the source of truth for ticket state (`WORKING`, `WAITING`, `PR_OPEN`, `FAILED`, `CANCELLED`); Jira labels mirror it. `label_synced` is false from a state change until the label is written, and the poller repairs it. Slot and budget checks in `TicketStore.claim`/`resume` run under one advisory lock so concurrency and the monthly cap cannot be raced.

Shutdown aborts runs without failing tickets: they stay `WORKING` and `Poller.recover()` continues them on the next start in the same session and worktree.

### Agent restrictions

Four independent layers; a change to one must not assume another:

1. OS sandbox settings: `src/policy/sandbox.ts`.
2. Explicit environment (`agentEnvironment` in `runner.ts`): nothing is inherited from the service process.
3. Deny-by-default tool policy: a `PreToolUse` hook calls `decideToolUse` (`src/policy/toolPolicy.ts`), the single decision point for every tool call; `canUseTool` denies whatever the hook did not decide. Shell commands are parsed by `src/policy/shell.ts` (one command, allowlisted prefix, no pipes or chaining).
4. Delivery by the service, which rechecks protected paths. The one accepted `pubspec.yaml` change (adding a dependency on another workspace package) is judged in `src/policy/dependencies.ts` against the last commit.

### SDK behaviour the code depends on

`docs/sdk-notes.md` records these with evidence; read it before changing `runner.ts`. The ones that are easy to break:

- On resume, the SDK's cost figures are cumulative for the session, so a run's cost is the difference from `session_cost_usd`, and `maxBudgetUsd` has the earlier cost added.
- The structured result arrives as a `StructuredOutput` tool call that passes through the `PreToolUse` hook, so the hook must allow it.
- `interrupt()` needs a streamed prompt, which is why the prompt is an async iterable kept open until the run ends.
- An aborted run has no result message; its cost is the estimate from `src/agent/pricing.ts`.
- `projectConfigRoot` points at the clone on the base branch, so settings and hooks never come from the ticket branch.
- `tools` restricts the tool set; `allowedTools` does not.

## Conventions

- ESM with `NodeNext`: relative imports end in `.js`. `verbatimModuleSyntax` requires `import type` for types.
- `exactOptionalPropertyTypes` is on: optional properties are passed with conditional spreads (`...(x ? { x } : {})`), not as `undefined`.
- Configuration is only read in `src/config.ts` (zod), from environment variables. A new setting goes there, in `.env.example`, and in the README tables.
- Migrations are SQL strings in `src/db/migrations.ts`. Never edit one that has shipped; add a new one.
- `Services` (`src/pipeline/services.ts`) uses `Pick<>` of each client so tests can replace the outward-facing parts. A newly used client method must be added to the `Pick`.
- Text posted to Jira uses Jira wiki markup (`{noformat}`), not Markdown.

## Tests

- `test/helpers/harness.ts` runs the real `Pipeline`, `Poller`, stores, and `Workspace` against a fake Jira, fake Azure DevOps, a scripted agent, and real temporary git repositories. `test/pipeline.test.ts` is built on it.
- `test/helpers/db.ts` gives each test file a fresh, migrated Postgres schema (`TEST_DATABASE_URL`, defaulting to the docker-compose database).
- `test/helpers/fakeAgent.ts` provides `testConfig()` and a scripted `queryFn` to drive `AgentRunner` without the SDK.

## OpenSpec

Changes are specified under `openspec/changes/<name>/` (proposal, design, delta specs, tasks) and worked on with the `openspec-*` skills. Both existing changes are implemented but not yet archived, so `openspec/specs/` is still empty and the requirements live in each change's `specs/` directory.
