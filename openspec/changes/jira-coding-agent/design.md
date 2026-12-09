# Design

## Context

See `proposal.md` for motivation and scope, and `specs/` for the behaviour this design must deliver.

Constraints that shape the approach:

- Jira is Data Center (self-hosted): REST API v2, personal access token, no hosted MCP connector, and it cannot reach a developer laptop with webhooks.
- The repository is on Azure DevOps Server (self-hosted), which already runs the full Flutter test suite on every pull request (about 30 minutes).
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

- A true OS-level sandbox on the local machine (deferred to the server deployment).
- A web UI or dashboard; Jira labels, comments, and stored transcripts are the interface.
- Generic support for other trackers, git hosts, or project types. Seams exist where they are free, but nothing is built for them.

## Decisions

### 1. Deterministic orchestrator around a narrow agent

```
+--------------------------- service process ---------------------------+
|                                                                       |
|  poller --> pipeline (state machine) --> agent runner --> Agent SDK   |
|    |             |        |                  |                        |
|    v             v        v                  v                        |
|  Jira client   Postgres  workspace        permission                  |
|  (REST v2)               (git, flutter)   policy                      |
|                  |                                                    |
|                  v                                                    |
|            Azure DevOps client (REST)                                 |
+-----------------------------------------------------------------------+
```

The orchestrator (plain TypeScript) owns every side effect outside the worktree: claiming, labels, comments, worktree lifecycle, dependency fetch, the analysis gate, commit, push, and pull request. The agent only edits files, runs allowed commands, and asks questions.

*Why:* side effects on Jira and Azure DevOps must be predictable and must not depend on the model choosing to do them. It also lets the agent run with no credentials.
*Alternative considered:* giving the agent Jira and git tools and letting it drive the whole flow. Rejected: less predictable, and it puts tokens within the agent's reach.

### 2. Ticket state machine, with Postgres as the source of truth

```
                 claim                    finished + gate ok
  (eligible) ----------> WORKING ------------------------------> PR_OPEN
                          ^   |
          assignee reply  |   | ask_human
          + free slot     |   v
                         WAITING

  WORKING or WAITING --(trigger label removed)--> CANCELLED (row closed)
  WORKING --(limit, gate, not doable, error)----> FAILED
  FAILED  --(ai-failed label removed)-----------> (eligible)
```

Jira labels mirror this state for humans; they are written after the database transition. Humans steer by editing labels (remove `aiagent` to cancel, remove `ai-failed` to retry), which the poller detects by comparing Jira against the database.

Tables:

- `tickets`: ticket key (unique), state, branch, worktree path, agent session id, question comment id and timestamp, cost total, fix rounds used, pull request URL, failure reason, timestamps.
- `runs`: ticket key, start and end time, outcome, cost, transcript (JSON).

Claiming is an insert or state update guarded by the unique key and a row lock; the slot count is checked in the same transaction under an advisory lock, so two instances cannot exceed the concurrency limit or claim the same ticket.

*Why Postgres:* chosen by the team; it also makes multi-instance claiming safe from the start.
*Alternative considered:* Jira labels as the only state. Rejected: no place for session ids and costs, and label edits are not atomic.

### 3. Polling loop

One loop on a configurable interval, in this order:

1. **Reconcile:** for tickets the database holds as WORKING or WAITING, read their labels; cancel those that lost the trigger label. For FAILED tickets, detect removal of `ai-failed`.
2. **Resume:** for WAITING tickets, read comments newer than the question; resume when one is authored by the current assignee and a slot is free.
3. **Claim:** run the configured JQL for eligible tickets and claim while slots are free.

Resumes are served before new claims so answered tickets are not starved.

Jira calls: `POST /rest/api/2/search`, `GET/POST /rest/api/2/issue/{key}/comment`, `PUT /rest/api/2/issue/{key}` with label add/remove operations, and `GET /rest/api/2/myself` once at startup to learn the bot's username. Authors and assignees are compared by username (Data Center has no account ids).

*Alternative considered:* webhooks. Rejected: Jira cannot reach a laptop, and polling moves to a server unchanged.

### 4. Questions: end the run and resume the session

The agent gets one custom tool, `ask_human(question)`, defined in-process through the SDK's MCP tool helper. Its handler records the question and returns an instruction to stop. The run then ends normally, the orchestrator posts the comment, stores the session id, and marks the ticket WAITING. On reply, a new `query()` is started with the SDK's `resume` option and the new comments as the prompt, in the same worktree.

The run is allowed to end naturally rather than being aborted, so the session is fully written before it is resumed.

*Why:* nothing is held open while waiting, restarts are harmless, and the agent keeps its reasoning.
*Alternatives considered:* a tool call that blocks until a reply arrives (ties up a process for days, lost on restart); starting a fresh agent with the ticket thread (loses context, repeats exploration).

The same resume mechanism serves the analysis fix rounds and restart recovery.

### 5. Permission layers

1. **No credentials.** The agent subprocess receives an explicit, minimal environment. Jira and Azure DevOps tokens exist only in the orchestrator's memory. Pushes pass the token per invocation (`git -c http.extraheader=...`), never through stored git configuration or a credential helper.
2. **Deny by default.** Only file tools, the shell tool, and `ask_human` are enabled; web fetch and web search are disabled. A permission callback decides every tool call and never prompts:
   - File tools: the resolved path must be inside the ticket's worktree.
   - Shell: the command must match an allowed prefix from configuration (`flutter analyze`, `flutter test`, `flutter pub get`, `dart format`, `dart fix`, `dart run build_runner`, `git status`, `git diff`, `git log`) and must not contain command chaining, pipes, redirection, or substitution.
3. **Protected paths.** Before any push, changed files are matched against configured glob patterns. The default list covers the pipeline definitions, Android and iOS signing configuration, and the agent's own guidance and settings (`CLAUDE.md`, `.claude/`), so the agent cannot change the rules for later tickets. A match blocks the push entirely, because a pushed branch can itself trigger a pipeline.

Only the repository's project-level settings are loaded, so `CLAUDE.md` is honoured and the developer's personal Claude settings on the host are not.

*Alternative considered:* a container per run from the start. Deferred: it is the right answer for the server, but slows the prototype; layers 1 and 3 plus mandatory human review cover the local phase.

### 6. Workspace handling

- One long-lived clone of the repository; each ticket gets `git worktree add` under a configured directory on branch `ai/<KEY>`, from freshly fetched `origin/develop`, or from the existing remote branch on retry.
- Git operations that touch shared repository state (fetch, worktree add and remove, push) are serialised through a mutex; agent work in separate worktrees runs in parallel.
- `flutter pub get` runs before the agent starts. Code generation is left to the agent, guided by the repository's `CLAUDE.md`, because only some tickets need it.
- The Flutter and Dart executables are configurable so a version manager can be used.

### 7. Delivery

After a "finished" outcome: run `flutter analyze` in the worktree; on failure resume the session with the output, up to the configured number of rounds. Then the protected path check, `git add -A` and commit as the bot identity, push, and create the pull request through the Azure DevOps Server REST API (`POST .../_apis/git/repositories/{repo}/pullrequests`, personal access token as basic auth). The description is the agent's final summary plus the ticket link and a dependency notice when `pubspec.yaml` or `pubspec.lock` changed.

*Why analyze only:* CI already runs the full suite on every pull request; repeating 30 minutes locally per ticket buys nothing.
*Alternative considered:* the `az` CLI. Rejected: an extra host dependency for one HTTP call.

### 8. Limits

- **Cost:** each run's cost is read from the SDK's result message and added to the ticket total. Each run is started with the remaining budget as its limit, and the orchestrator also checks the total after every run.
- **Timeout:** a timer per run aborts the SDK query and its child processes.
- **Failure path:** one function handles every failure: preserve partial work (commit and push the branch unless a protected path is touched), set FAILED, label, comment, remove the worktree, free the slot.

### 9. Decisions made here beyond the exploration

These were not explicitly discussed and are called out for review:

- **Retry reuses the branch.** If `ai/<KEY>` exists on the remote, a retry continues from it with a new agent session and a fresh cost budget. Deleting the branch forces a clean start.
- **Partial work is pushed.** On failure or cancellation the branch is pushed, not only kept locally, so it is reachable once the service runs on a server.
- **Protected path violations push nothing**, including partial work.

## Risks / Trade-offs

- **Allowlist is not a sandbox** (`flutter test` runs agent-written Dart with the service user's rights, including network and home directory access) → run the service under a dedicated OS user with no personal SSH keys or tokens; container isolation when moving to a server.
- **The model API key is visible to the agent's shell**, since the agent process needs it → use a key dedicated to this service with a spend limit.
- **Agent sessions are stored on the local disk** by the SDK and tied to the worktree path → in-flight tickets do not survive a move to another machine; drain WORKING and WAITING tickets before migrating, or copy the session directory and keep paths identical.
- **Jira and the database can disagree** if the process dies between the two writes → the database is written first and labels are re-applied by the reconcile step on the next poll.
- **Agent cannot see the app** → UI-appearance tickets produce plausible but unverified changes; the label is a human judgement that the ticket is verifiable by analysis and tests.
- **A prompt in ticket text or comments could misdirect the agent** → labelers are trusted, replies count only from the assignee, the agent has no credentials or web access, protected paths are blocked, and every change goes through human review.
- **Parallel Flutter runs are heavy** → default concurrency is 1; raise it deliberately per host.
- **Waiting tickets keep worktrees indefinitely** → acceptable at prototype scale; disk use is visible from the `tickets` table.
- **Shell command matching can be bypassed by an unforeseen syntax** → chaining and substitution are rejected outright rather than parsed, and the list is prefix-based and short.

## Migration Plan

1. Local: Postgres through Docker Compose, the service as a Node process, a dedicated clone of the Flutter repository, bot accounts on Jira and Azure DevOps Server.
2. First tickets on a low concurrency and a conservative cost cap; tune both from stored run data.
3. Server later: same configuration surface, a container image with the Flutter SDK, per-run container isolation, managed Postgres.

Rollback is stopping the process; tickets keep their labels and can be released by removing them.

## Open Questions

- The default cost cap value; to be set from the first real tickets.
- The Azure DevOps Server version, which fixes the REST `api-version`.
- Whether the Jira version supports personal access tokens (8.14 or later); otherwise basic auth for the bot user.
- The exact protected path patterns for this repository.
- Exact Agent SDK option names for the per-run budget limit and settings loading, to be confirmed against the current SDK documentation during implementation.
