# Design

## Context

See `proposal.md` for motivation and scope, and `specs/` for the behaviour this design must deliver.

Constraints that shape the approach:

- Jira is Cloud: REST over HTTPS, a bot account with an email address and API token, users identified by account id, and it cannot reach a developer laptop with webhooks.
- The repository is on Azure DevOps Server 2022 (self-hosted). Its default branch is `main`; there is no `develop`. Branch policies on `main` run build validation on every non-draft pull request: the unit tests (four shards of about five minutes), an AI review, and a team notification. A pipeline merges `main` into every open non-draft pull request branch after each push to `main`.
- The repository is a pub workspace of about 275 packages. Generated code is committed. Code generation runs per package, from inside the package directory. A pre-commit hook enforces the team's commit checks: `dart analyze`, `flutter analyze`, `bloc lint`, and three verification scripts under `tool/`.
- The repository has its own `CLAUDE.md` and `.claude/` directory (skills, agents, and a settings file whose allow rules are broader than this service permits).
- The service starts on a developer's machine and must move to a server later without redesign.
- A human answer to an agent question can take minutes or days.
- The bot may label and comment on tickets but must not transition status or change the assignee.
- Source code may be sent to the Claude API.

## Goals / Non-Goals

**Goals:**

- A single deployable process with all environment-specific values in configuration.
- An agent that can be interrupted for days and continue with its context intact.
- A blast radius limited by construction: the agent can produce a diff and nothing else.
- State that survives restarts and is safe for more than one service instance.

**Non-Goals:**

- Container isolation per run (deferred to the server deployment; the local phase uses the SDK's OS sandbox).
- A web UI or dashboard; Jira labels, comments, and stored transcripts are the interface.
- Generic support for other trackers, git hosts, or project types. Seams exist where they are free, but nothing is built for them.

## Decisions

### 1. Deterministic orchestrator around a narrow agent

```
+--------------------------- service process ---------------------------+
|                                                                       |
|  poller --> pipeline (state machine) --> agent runner --> Agent SDK   |
|    |             |        |                  |               |        |
|    v             v        v                  v               v        |
|  Jira client   Postgres  workspace        permission      sandbox     |
|  (REST)                  (git, flutter)   policy                      |
|                  |                                                    |
|                  v                                                    |
|            Azure DevOps client (REST)                                 |
+-----------------------------------------------------------------------+
```

The orchestrator (plain TypeScript) owns every side effect outside the worktree: claiming, labels, comments, worktree lifecycle, dependency fetch, the check gate, commit, push, and pull request. The agent only edits files, runs allowed commands, and asks questions.

*Why:* side effects on Jira and Azure DevOps must be predictable and must not depend on the model choosing to do them. It also lets the agent run with no credentials.
*Alternative considered:* giving the agent Jira and git tools and letting it drive the whole flow. Rejected: less predictable, and it puts tokens within the agent's reach.

### 2. Ticket state machine, with Postgres as the source of truth

```
                 claim                    finished + gate ok
  (eligible) ----------> WORKING ------------------------------> PR_OPEN
       ^                  ^   |                                     |
       |  assignee reply  |   | ask_human                           |
       |  + free slot     |   v                                     |
       |                 WAITING                                    |
       |                                                            |
       +------------------(ai-pr-open label removed)----------------+
       +------------------(ai-failed label removed)------- FAILED

  WORKING or WAITING --(trigger label removed)--> CANCELLED (row closed)
  WORKING --(limit, gate, not doable, error)----> FAILED
```

Jira labels mirror this state for humans; they are written after the database transition. Humans steer by editing labels, which the poller detects by comparing Jira against the database:

- removing `aiagent` cancels a ticket that is being worked on or waiting;
- removing `ai-failed` retries a failed ticket;
- removing `ai-pr-open` re-queues a ticket that has a pull request (decision 9);
- removing `ai-working` or `ai-waiting` by hand means nothing: the label is put back.

Tables:

- `tickets`: ticket key (unique), state, branch, worktree path, agent session id, question comment id and timestamp, pull request comment timestamp, cost total, fix rounds used, pull request URL, failure reason, timestamps.
- `runs`: ticket key, start and end time, outcome, cost, transcript (JSON).
- `service_comments`: ticket key and the Jira id of every comment the service posted.

Claiming is an insert or state update guarded by the unique key and a row lock; the slot count and the monthly budget are checked in the same transaction under an advisory lock, so two instances cannot exceed the concurrency limit or claim the same ticket.

*Why Postgres:* chosen by the team; it also makes multi-instance claiming safe from the start.
*Alternative considered:* Jira labels as the only state. Rejected: no place for session ids and costs, and label edits are not atomic.

### 3. Polling loop

One loop on a configurable interval, in this order:

1. **Reconcile:** for tickets the database holds as WORKING or WAITING, read their labels; cancel those that lost the trigger label and put back a missing state label. For FAILED and PR_OPEN tickets, detect removal of `ai-failed` or `ai-pr-open`.
2. **Resume:** for WAITING tickets, read comments newer than the question; resume when one is authored by the current assignee and a slot is free.
3. **Claim:** run the configured JQL for eligible tickets and claim while slots are free.

Resumes are served before new claims so answered tickets are not starved. Both steps are skipped while the monthly budget is exhausted (decision 8); reconcile always runs, so cancellation and label repair keep working.

Jira Cloud calls, authenticated with basic auth (bot email and API token):

- search: `POST /rest/api/3/search/jql`, paged by token;
- issue, comments, and labels: `GET /rest/api/2/issue/{key}`, `GET/POST /rest/api/2/issue/{key}/comment`, `PUT /rest/api/2/issue/{key}` with label add and remove operations. Version 2 is used here so descriptions and comments are plain text rather than document trees;
- `GET /rest/api/2/myself` once at startup to learn the bot's account id.

Assignees are compared by account id. The paths above were confirmed against the live site in the walking skeleton.

**The service's own comments are recognised by id, not by author.** No separate Jira account is available for the bot, so the service runs with a developer's API token, and on that developer's own tickets the bot and the assignee are the same account. The service records the id of every comment it posts (`service_comments`); a comment counts as a reply when its author is the current assignee and its id is not recorded. This also stays correct if a dedicated bot account is introduced later.

*Alternative considered:* webhooks. Rejected: Jira Cloud cannot reach a laptop, and polling moves to a server unchanged.

### 4. Agent runs: questions, outcomes, and sessions

**Questions.** The agent gets one custom tool, `ask_human(question)`, defined in-process with the SDK's `tool` and `createSdkMcpServer` helpers. Its handler records the question and returns an instruction to stop. The run then ends normally, the orchestrator posts the comment, and marks the ticket WAITING. On reply, a new `query()` is started with the SDK's `resume` option and the new comments as the prompt, in the same worktree.

**Outcomes.** The run's final result is structured (`outputFormat` with a JSON schema): an `outcome` of `finished` or `not_doable`, and a `summary`. A recorded question takes precedence over the structured result. A run that ends without a valid structured result and without a question is a failure. The outcome is therefore never inferred from prose.

**Sessions.**

- The session id is read from the SDK's first (`init`) message and stored on the ticket immediately, so a crash mid-run can be resumed.
- Session files are kept in a directory owned by the service (`CLAUDE_CONFIG_DIR`), not in a user's home. Moving the service means copying that directory.
- The SDK's documented default is to delete session files after 30 days. The service passes `settings: { cleanupPeriodDays }` with a long value. A probe could not make the deletion happen in SDK runs at all, with or without the setting, so its effect is unobserved; the fallback below is what the guarantee rests on.
- **Fallback:** when a resume fails because the session no longer exists, the orchestrator starts a new session in the same worktree, seeded with the ticket content, the earlier questions and answers, and the current diff. This makes "waits indefinitely" true regardless of retention.

*Why end the run rather than block:* nothing is held open while waiting, restarts are harmless, and the agent keeps its reasoning.
*Alternatives considered:* a tool call that blocks until a reply arrives (ties up a process for days, lost on restart); always starting a fresh agent with the ticket thread (loses context, repeats exploration; kept only as the fallback).

The same resume mechanism serves the gate fix rounds, restart recovery, and re-queue after a pull request.

### 5. Permission layers

1. **Sandbox.** The SDK's `sandbox` option is enabled for every command the agent starts (Seatbelt on macOS, bubblewrap on Linux), with unsandboxed commands disallowed and the run refused when the sandbox is unavailable.
   - Writes: only the worktree, plus configured tool directories. The walking skeleton established the list: the pub cache and the Flutter SDK's `bin/cache`.
   - Network: denied except configured hosts, by default none. Loopback binding is allowed, because `flutter test` needs it. The sandbox asks for unlisted hosts through `canUseTool` (tool name `SandboxNetworkAccess`); the callback denies.
   - Reads: denied for the service's configuration file and for credential locations in the home directory.
   - Consequence: agent-written code run by `flutter test` or `build_runner` cannot write git hooks or git configuration, because a worktree's git directory lives in the main clone, outside the worktree.
2. **No credentials.** The agent subprocess receives an explicit, minimal environment (the SDK's `env` option replaces the environment rather than merging). Jira and Azure DevOps tokens exist only in the orchestrator's memory.
3. **Deny by default.** Only file tools, the shell tool, and `ask_human` are enabled; web fetch and web search are removed. The policy is enforced in a `PreToolUse` hook and again in the `canUseTool` callback, and never prompts:
   - File tools: the resolved path must be inside the ticket's worktree, and a write to a protected path (layer 4) is refused at once, so the agent learns immediately instead of failing at delivery.
   - Shell: the command must be an allowed prefix from configuration, optionally preceded by `cd <path inside the worktree> &&`. The shell keeps its working directory between commands, so a relative `cd` target is resolved against the directory the hook reports. Any other chaining, pipes, redirection, or substitution is refused. `git diff --no-index` and git output-to-file options are refused.
   - Default allowed prefixes: `flutter analyze`, `flutter test --no-pub`, `dart analyze`, `dart test`, `dart format`, `dart fix`, `dart run build_runner`, `bloc lint`, `tool/test.sh`, `tool/verify_tokens.sh`, `tool/verify_strings.sh`, `tool/verify_conventions.sh`, `git status`, `git diff`, `git log`.
4. **Protected paths.** Changed files are matched against configured glob patterns before the gate runs and again before any push. A match blocks the push entirely. Defaults for this repository:
   - `.azuredevops/**`, `.github/**`, `.claude/**`, `CLAUDE.md`
   - `hooks/**`, `tool/**`, `analysis_options.yaml` (root)
   - `**/fastlane/**`, `**/Gemfile*`
   - `apps/*/android/**/*.gradle*`, `apps/*/android/gradle.properties`
   - `**/*.xcodeproj/**`, `**/*.entitlements`
   - `**/google-services.json`, `**/GoogleService-Info.plist`
   - `apps/*/config/**`, `apps/*/scripts/**`
   - `**/pubspec.yaml`, `pubspec.lock` (dependency changes are out of scope, decision 6)
5. **Orchestrator git hygiene.** Every git command the orchestrator runs uses `-c core.hooksPath=/dev/null` and a scrubbed environment. Pushes pass the token per invocation through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` environment variables (setting `http.extraheader` and an empty `credential.helper`), never through stored git configuration, a credential helper, or the command line, where it would be visible in the process list. The walking skeleton confirmed this against the server, with planted hooks left unrun.

**Why the hook as well as the callback.** The SDK does not call `canUseTool` for a call that an allow rule in the loaded settings approves. The repository tracks no settings file today, but developers keep local ones with broad allow rules, and one could be committed later. The walking skeleton confirmed that a `PreToolUse` hook denial stands even when an allow rule matches. Project settings are loaded (`settingSources: ["project"]`) so `CLAUDE.md` and the repository's skills are available; user-level settings on the host are not.

**Agent configuration comes from the trusted checkout.** The SDK's `projectConfigRoot` option is set to the service's main clone, which is kept at the fetched base branch. Project settings, hooks, and the `.claude` trees (skills, agents, commands) are then read from there and not from the ticket branch in the worktree, so a branch cannot change the rules of its own run. `.claude/**` stays on the protected path list as the second layer, which also keeps such changes out of pull requests. The walking skeleton confirmed this for settings, and showed that `CLAUDE.md` is the exception: it is read from the worktree. That is why file-tool writes to protected paths are refused up front (layer 3).

*Alternative considered:* a container per run from the start. Deferred: it is the right answer for the server, and the sandbox covers the local phase.

### 6. Workspace handling

- One long-lived clone of the repository, dedicated to the service. Its own checkout is never worked in: after each fetch it is reset to the base branch, because it is the agent's trusted configuration root (decision 5). Each ticket gets `git worktree add` under a configured directory on branch `ai/<KEY>`, from freshly fetched `origin/main`, or from the existing remote branch on retry or re-queue.
- The worktree directory must not have a dot-prefixed segment in its path, because `bloc lint` skips such paths.
- Git operations that touch shared repository state (fetch, worktree add and remove, push) are serialised through a mutex; agent work in separate worktrees runs in parallel.
- `flutter pub get` runs once at the workspace root before the agent starts. Nothing else is needed, because generated code is committed. Code generation after an annotation change is left to the agent, per package, as the repository's `CLAUDE.md` describes.
- **Preparation changes tracked files** (on this repository: `pubspec.lock` and two iOS `xcconfig` files, depending on the host's Flutter SDK). After preparation the orchestrator records each changed file and a hash of its content. At commit time a recorded file whose content still has that hash is left out of the commit and out of the protected path check; it is not the agent's work.
- **Dependency changes are out of scope for the prototype.** Dart cannot reach the package registry from inside the sandbox (TLS failure, cause not established), so the agent cannot resolve dependencies. The agent is told to declare such a ticket not doable, `flutter pub get` is not an allowed command, the agent's test command is `flutter test --no-pub`, and dependency manifests are protected paths.
- The service does not merge `main` into ticket branches. Once a pull request is open, the repository's own sync pipeline does that; conflicts surface on the pull request.
- The Flutter and Dart executables are configurable so the repository's pinned SDK version can be used.

### 7. Delivery

After a `finished` outcome:

1. Protected path check (decision 5).
2. **Gate:** run the configured check commands in the worktree, with standard input closed (`bloc lint` otherwise stops at an update prompt). On untouched `main` the six defaults take about 70 seconds together. The defaults mirror the repository's pre-commit hook: `dart analyze`, `flutter analyze`, `bloc lint apps packages`, `tool/verify_tokens.sh`, `tool/verify_strings.sh`, `tool/verify_conventions.sh`. On failure, resume the session with the output, up to the configured number of rounds.
3. Protected path check again, since fix rounds change files.
4. Stage everything except files changed only by preparation (decision 6), commit as the bot identity, push.
5. **Pull request:** query Azure DevOps for an active pull request from the branch (`GET .../pullrequests?searchCriteria.sourceRefName=...&searchCriteria.status=active`). If one exists the push has already updated it; otherwise create one (`POST .../_apis/git/repositories/{repo}/pullrequests`, `api-version=7.0`, personal access token as basic auth), non-draft so build validation runs. The description is the agent's summary plus the ticket link.
6. Comment on the ticket with the pull request link (or that it was updated), set `ai-pr-open`, remove the worktree.

*Why the commands and not the hook script itself:* the hook is in the worktree and the service disables hooks for its own commits; listing the commands in configuration keeps the gate explicit. `hooks/**` and `tool/**` are protected, so the verification scripts that run are the reviewed ones.
*Why no test suite:* CI runs it on every pull request.
*Alternative considered:* the `az` CLI. Rejected: an extra host dependency for two HTTP calls.

### 8. Limits

- **Cost:** each run's cost is accumulated from the usage reported on the SDK's messages as they arrive (deduplicated by message id). The cost is added to the ticket total and stored on the run.
- **Result figures are cumulative on resume.** A probe showed that the result message of a resumed run reports totals for the whole session, not for the run. The orchestrator therefore stores the session's last reported total and uses the difference when reconciling a run's accumulated cost. Whether `maxBudgetUsd` on a resumed run is compared against the session total or the run is checked in the walking skeleton; until then the limit passed is the session's last total plus the remaining budget, which is correct in the first case and merely loose in the second, and the orchestrator's own check after each message is the effective limit.
- **Two caps:** a per-ticket cap (default 10 USD) bounds one bad ticket; a monthly cap (default 200 USD) bounds the bill. Monthly spend is the sum of `runs.cost` for runs started in the current calendar month in the configured time zone (default UTC); no separate table or counter is kept. Each run is started with the smaller of the ticket's remainder and the month's remainder as its `maxBudgetUsd`, and the orchestrator also checks both totals after every run.
- **Monthly cap exhausted:** the claim and resume transactions check the month's remainder under the same advisory lock as the slot count and do nothing when it is zero. Tickets are not labelled or commented; work continues when the month rolls over or the cap is raised. A run stopped by the monthly cap fails like any other, with the monthly budget as the stated reason.
- **Stopping a run** (timeout or cancellation): the orchestrator calls the query's `interrupt()`, which ends the run with a result message and so a cost figure. If no result arrives within a short grace period it aborts through the `abortController`, and the accumulated per-message cost stands. A probe confirmed that an abort ends the shell tool's child processes and produces no result message.
- **Failure path:** one function handles every failure: preserve partial work (commit and push the branch unless a protected path is touched), set FAILED, label, comment, remove the worktree, free the slot.

### 9. After a pull request, retries, and manual label edits

- **Re-queue.** Removing `ai-pr-open` while `aiagent` is present makes the ticket eligible again. The worktree is created from the remote branch (which may contain merges from `main`), the stored session is resumed (or the seeded fallback of decision 4 is used), and the prompt is the comments added since the pull request comment. The ticket gets a fresh budget. Delivery pushes to the same branch and so updates the open pull request. If the developer wrote nothing, the agent can ask.
- **Retry after failure.** Removing `ai-failed` makes the ticket eligible again. If `ai/<KEY>` exists on the remote, the retry continues from it with a new agent session and a fresh budget. Deleting the branch forces a clean start.
- **Partial work is pushed.** On failure or cancellation the branch is pushed, not only kept locally, so it is reachable once the service runs on a server. No pipeline in this repository triggers on such a branch without a pull request.
- **Protected path violations push nothing**, including partial work.
- **Merged or abandoned pull requests are not tracked.** `ai-pr-open` stays on the ticket as a record.

## Risks / Trade-offs

- **The agent can write to the Flutter SDK the orchestrator runs.** The SDK's `bin/cache` must be writable inside the sandbox, and the orchestrator runs dependency fetch and the gate from the same SDK outside it, so agent-run code could replace a tool the orchestrator later executes with its tokens in memory → accepted for the local prototype with one SDK, on the grounds that labellers are trusted; separate SDK directories for agent and orchestrator close it and are planned for the server deployment.
- **The service acts on Jira and Azure DevOps as a developer, not as a bot account** (no Jira seat is available) → comments and pull requests carry that developer's name, and that developer cannot approve the service's pull requests under the repository's reviewer policy; the service's comments start with a fixed line saying they are automated.
- **Tickets that need a dependency change cannot be done** → the agent says so on the ticket; revisit by having the orchestrator fetch dependencies outside the sandbox on request.
- **Reads are open inside the sandbox except for denied paths** → run the service under a dedicated OS user with no personal SSH keys or tokens, and deny reads of the service directory.
- **The model API key is visible to the agent's shell**, since the agent process needs it → the sandbox's network allowlist limits where it could be sent; use a key dedicated to this service with a spend limit.
- **The monthly cap is soft** (with concurrency above 1, parallel runs can each be given the same remainder, and `maxBudgetUsd` can overshoot by one response) → the hard limit is the spend limit on the dedicated API key; set it at or slightly above the monthly cap.
- **An exhausted monthly budget is invisible on Jira** (a newly labelled ticket is simply not picked up) → the service logs the condition on every poll; a ticket-level signal is left out of the prototype.
- **Tickets that legitimately need a protected file fail** (for example adding a package means editing `tool/setup.sh`) → the failure comment names the files; such tickets are done by hand or the pattern list is narrowed deliberately.
- **The repository's `CLAUDE.md` is large** (about 164 KB) and is part of every run → it is cached by the API, but it sets a floor on cost per run; the per-ticket cap is set with that in mind.
- **The repository's guidance addresses a developer's interactive session** (it tells the reader to commit, to use its own worktree convention, to route work to subagents) → the service's system prompt states that the service commits and that only the enabled tools exist.
- **Jira and the database can disagree** if the process dies between the two writes → the database is written first and labels are re-applied by the reconcile step on the next poll.
- **Jira Cloud rate limits and API token expiry** → the poll interval is configurable, calls back off on 429, and token renewal is an operations task in the README.
- **Agent cannot see the app** → UI-appearance tickets produce plausible but unverified changes; the label is a human judgement that the ticket is verifiable by analysis and tests.
- **A prompt in ticket text or comments could misdirect the agent** → labelers are trusted, replies count only from the assignee, the agent has no credentials, no web tools, and a sandboxed shell, protected paths are blocked, and every change goes through human review.
- **Every push to an open pull request resets reviewer votes and re-runs build validation** (repository policy) → expected; a re-queue is a new review.
- **Parallel Flutter runs are heavy** → default concurrency is 1; raise it deliberately per host.
- **Waiting tickets keep worktrees indefinitely** → acceptable at prototype scale; disk use is visible from the `tickets` table.
- **Shell command matching can be bypassed by an unforeseen syntax** → the sandbox, not the matcher, is the boundary; the matcher keeps the agent on intended commands.

## Migration Plan

1. Local: Postgres through Docker Compose, the service as a Node process under a dedicated OS user, a dedicated clone of the Flutter repository, bot accounts on Jira Cloud and Azure DevOps Server.
2. Walking skeleton first (tasks group 2), then the full service. First tickets on concurrency 1 and the default caps; tune both from stored run data.
3. Server later: same configuration surface, a container image with the Flutter SDK, per-run container isolation, managed Postgres.

Rollback is stopping the process; tickets keep their labels and can be released by removing them.

## Open Questions

Settled values are in the decisions above. What remains can only be answered by running code, and is assigned to tasks:

- Whether `maxBudgetUsd` on a resumed run counts the session or the run. A probe suggests the run, but with a single response it is not conclusive; the design does not depend on the answer.
- Whether 10 USD per ticket is the right default; revisit after the first real tickets.
