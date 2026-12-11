# Tasks

## 1. Project setup

- [x] 1.1 Create the Node/TypeScript project (strict mode, lint, test runner, build script) and verify `npm run build` and `npm test` succeed on an empty suite
- [x] 1.2 Add dependencies (`@anthropic-ai/claude-agent-sdk`, Postgres client, schema validation, logger) and verify a clean install succeeds
- [x] 1.3 Add a Docker Compose file for local Postgres and verify the database accepts a connection
- [x] 1.4 Record in `docs/sdk-notes.md` the SDK options the design relies on (`resume`, `maxBudgetUsd`, `outputFormat`, `settingSources`, `sandbox`, `env`, `hooks`, `canUseTool`, `tool` and `createSdkMcpServer`, `interrupt()`, `abortController`) and verify with minimal throwaway scripts the four points the documentation leaves open: whether session retention can be raised from the SDK, whether `total_cost_usd` on a resumed run includes earlier runs, whether aborting kills child processes of the shell tool, and which environment variables the subprocess requires

## 2. Walking skeleton

Throwaway scripts against the real systems, with no database and no poller. Their purpose is to prove the risky assumptions before the service is built.

- [x] 2.1 Script the Jira Cloud calls (current user, JQL search with paging, read issue, read and add comment, add and remove a label) with the bot's email and API token against a test ticket, and verify each call succeeds, that authors and assignee carry account ids, and that status and assignee are unchanged
- [x] 2.2 Create the dedicated clone and a worktree from `origin/main` outside any dot-prefixed directory, run `flutter pub get` and each default gate command on the untouched worktree, and verify all pass; record each command's duration
- [x] 2.3 Run the agent in that worktree with the sandbox enabled on a hard-coded trivial task, and verify that `flutter test` in one package and `cd <package> && dart run build_runner build` work; record the writable directories and network hosts that had to be allowed
- [x] 2.4 In the same setup verify the boundaries: a test that writes outside the worktree fails, a test that writes into the main clone's `.git/hooks` fails, a request to a host not on the list fails, a read of the service directory fails, a command the repository's own settings allow (`python3 -c`) is refused by the `PreToolUse` hook, and with `projectConfigRoot` set to the main clone a `.claude/settings.json` changed in the worktree has no effect; record whether `CLAUDE.md` is read from the config root or the worktree and whether `maxBudgetUsd` on a resumed run counts the session or the run
- [x] 2.5 Commit with hooks disabled, push the branch with a per-invocation token, create a pull request targeting `main` through the Azure DevOps REST API (`api-version=7.0`), and verify build validation starts and no credential is left in git configuration
- [x] 2.6 Write the findings to `docs/skeleton-findings.md` and verify that every open question in `design.md` has an answer there; where a finding contradicts the design, stop and revise the design before continuing

## 3. Configuration

- [x] 3.1 Implement configuration loading from environment (Jira base URL, bot email, API token, JQL, trigger label; Azure DevOps URL, collection, project, repository, token, API version; repository path, worktree directory, base branch, branch pattern; Flutter and Dart executables; concurrency, per-ticket cost cap, monthly cost cap and its time zone, run timeout, fix rounds, poll interval; command allowlist; gate commands; protected paths; sandbox writable directories, allowed hosts (default none), and denied read paths; session directory; model) with validation, and verify unit tests cover defaults (concurrency 1, base branch `main`, fix rounds 3, time zone UTC, per-ticket cap 10, monthly cap 200, API version 7.0) and rejection of missing required values and of a worktree directory with a dot-prefixed segment
- [x] 3.2 Write `.env.example` and a configuration section in `README.md`, and verify the service starts from a copy of the example with real values filled in

## 4. Persistence

- [x] 4.1 Create migrations for the `tickets`, `runs`, and `service_comments` tables per the design and verify they apply to an empty database and are idempotent
- [x] 4.2 Implement the ticket store (claim with slot check and monthly budget check in one transaction, monthly spend as the sum of run costs in the current calendar month of the configured time zone, state transitions including re-queue from PR_OPEN and retry from FAILED, cost accumulation, session, question, and pull request comment fields) and verify with database tests that two concurrent claims of one ticket yield one winner, that the concurrency limit is never exceeded, that no claim succeeds when the month's spend has reached the cap, and that a run from the previous month is not counted
- [x] 4.3 Implement the run store (create, finish with outcome, cost, duration, transcript) and verify a test reads back a stored transcript by ticket key

## 5. Jira client

- [x] 5.1 Implement the Jira Cloud client (JQL search with token paging, get issue with labels and assignee and a possibly null description, list comments, add comment, add and remove labels, current user) with basic auth and back-off on rate limiting, and verify with tests against response shapes observed in task 2.1
- [x] 5.2 Implement the eligibility filter (trigger label present, no service state label, assignee present) and verify unit tests cover the unassigned and already-handled cases from the `ticket-intake` spec
- [x] 5.3 Implement the state label writer that swaps exactly one service label and leaves all other labels untouched, and verify with a test that non-service labels survive every transition
- [x] 5.4 Implement reply detection (author is the current assignee by account id, and the comment id is not one the service recorded as its own; every posted comment starts with a fixed automated-comment line and has its id recorded) and verify tests for assignee reply, other user, the service's own comment, the service and the assignee sharing one account, and reassignment

## 6. Workspace

- [x] 6.1 Implement worktree creation (serialised fetch, reset of the main clone's own checkout to the base branch, branch from `origin/main` or from the existing remote branch) and removal, and verify with tests against a temporary git repository, including the existing-branch case
- [x] 6.2 Implement workspace preparation (`flutter pub get` at the workspace root) with failure reporting, recording each tracked file it changed with a hash of its content, and verify the success and failure paths with a stubbed executable and that a stub which modifies a tracked file yields that file in the record
- [x] 6.3 Implement the git mutex and verify a test runs two worktree creations concurrently without a lock error
- [x] 6.4 Implement the orchestrator's git runner (hooks disabled, scrubbed environment), changed-file listing that leaves out files changed only by preparation, commit as the bot identity, and push with a token passed through `GIT_CONFIG_*` environment variables, and verify in tests that a planted `pre-commit` and `pre-push` hook do not run, that a file changed only by preparation is not committed while one the agent changed further is, and that no credential is written to git configuration or appears in the command line

## 7. Permission policy and sandbox

- [x] 7.1 Implement the file path check (resolved path, including symlinks, must be inside the worktree) and verify unit tests refuse `..` traversal, absolute paths, and symlink escapes
- [x] 7.2 Implement the shell command check (allowed prefixes; an optional leading `cd` to a path inside the worktree, resolved against the shell's current directory; reject other chaining, pipes, redirection, substitution, `git diff --no-index`, and git output-to-file options) and verify unit tests accept each default allowed command and the `cd <package> && dart run build_runner build` form, and refuse `git push`, `git commit`, `curl`, `python3 -c`, `flutter pub get`, `flutter test` without `--no-pub`, a relative `cd ..` that leaves the worktree from a nested directory, `cd /tmp && ...`, and `flutter test && curl ...`
- [x] 7.3 Implement the protected path matcher with the default patterns from the design and verify unit tests for matches and non-matches, including a nested `analysis_options.yaml` that is not protected and a nested `pubspec.yaml` that is
- [x] 7.4 Implement the sandbox settings builder (writable directories, allowed hosts, loopback binding, denied read paths, unsandboxed commands disallowed, fail when unavailable) from configuration and the findings of task 2.3, and verify a unit test of the generated settings
- [x] 7.5 Document the permission layers and how to extend the allowlist, sandbox lists, and protected paths in `README.md`, and verify the documented configuration keys exist

## 8. Agent runner

- [x] 8.1 Implement the runner around the SDK `query()` (worktree as working directory, minimal explicit environment, service-owned session directory, project settings only with the main clone as `projectConfigRoot`, web tools removed, sandbox from task 7.4, policy enforced in a `PreToolUse` hook, with `canUseTool` denying everything that reaches it including sandbox network requests) and verify with an integration test in a sample repository that the agent edits a file and that an out-of-worktree read, a write to a protected path, a `git push`, and a command allowed by the sample repository's own settings are refused
- [x] 8.2 Implement the `ask_human` tool and the structured final result (`finished` or `not_doable` with a summary), with a recorded question taking precedence, and verify with integration tests that each outcome is reported correctly, that a run with no valid result is a failure, and that the session id is stored when the run starts
- [x] 8.3 Implement session resume with a new prompt, and the fallback that starts a seeded session (ticket content, earlier questions and answers, current diff) when the stored session is missing, and verify integration tests where a resumed run recalls a fact from the first run and where a deleted session file leads to a seeded run
- [x] 8.4 Implement the system prompt and ticket prompt (key, summary, description, comments with authors; how to ask questions; how to declare a ticket not doable; dependency changes are not doable; tests run with `--no-pub`; the service commits, the agent does not; only the enabled tools exist) and verify a snapshot test of the rendered prompt excludes attachments
- [x] 8.5 Implement cost capture accumulated from per-message usage and reconciled with the result message as a difference from the session's previous total, the per-run budget as the smaller of the ticket's and the month's remainder, the timeout, and stopping by interrupt with abort as the fallback (including child processes), and verify tests that a run stops on timeout and on budget, that a stopped run still records the cost it incurred, that a resumed run's cost excludes what earlier runs of the session cost, and that a run stopped by the monthly cap reports the monthly budget as its reason
- [x] 8.6 Store the transcript and run record for every run and verify it is present after a finished, a failed, and a stopped run
- [x] 8.7 Verify that the Jira and Azure DevOps tokens are absent from the agent's environment by having a test run print its environment through an allowed command

## 9. Azure DevOps client and delivery

- [x] 9.1 Implement the pull request client for Azure DevOps Server (find the active pull request for a source branch; create a non-draft pull request with title, description, source, and target branch) and verify with tests against response shapes observed in task 2.5
- [x] 9.2 Implement the check gate with fix rounds (run the configured commands with standard input closed, resume the agent with the failing output, stop after the configured rounds) and verify tests for clean, fixed-on-round-two, and still-failing
- [x] 9.3 Implement the delivery sequence (protected path check, gate, protected path check, commit, push, find or create the pull request, ticket comment, `ai-pr-open`, worktree removal) and verify tests that a protected path change pushes nothing, that a protected path touched during a fix round pushes nothing, that an active pull request is not duplicated, that a new one is created when the earlier one is completed or abandoned, that a dependency manifest change fails the ticket, and that a lock file changed only by preparation neither fails the ticket nor appears in the commit

## 10. Pipeline and poller

- [x] 10.1 Implement the uniform failure handler (preserve partial work unless a protected path is touched, `ai-failed`, reason comment, worktree removal, slot release) and verify tests for failure with changes, without changes, and with a protected path
- [x] 10.2 Implement the ticket pipeline (claim, workspace, run, then delivery, question, or failure) and verify with stubbed clients that each run outcome leads to the state and label defined in the specs
- [x] 10.3 Implement the question flow (post comment, store question id, `ai-waiting`, release slot; resume only on a newer comment by the current assignee; pass all new comments) and verify tests for assignee reply, non-assignee comment, reassignment, bot comment, no free slot, and exhausted monthly budget
- [x] 10.4 Implement the polling loop in the order reconcile, resume, claim, and verify a test that an answered ticket is resumed before a new ticket is claimed when one slot is free, and a test that with the monthly budget exhausted reconcile still runs while resume and claim are skipped and leave Jira untouched
- [x] 10.5 Implement cancellation (trigger label removed while working or waiting: stop the run, preserve partial work, clear the service label, remove the worktree) and retry (`ai-failed` removed: eligible again with a new session and a fresh ticket budget) and verify tests for each
- [x] 10.6 Implement re-queue (`ai-pr-open` removed: eligible again, worktree from the remote branch, session resumed or seeded, comments since the pull request comment as the prompt, fresh ticket budget) and restoring a hand-removed `ai-working` or `ai-waiting`, and verify tests for each
- [x] 10.7 Implement startup recovery (resume tickets recorded as working, re-apply labels that disagree with the database) and verify a test that kills the pipeline mid-run and restarts it
- [x] 10.8 Implement the service entry point with graceful shutdown and structured logs per ticket, and verify the process stops cleanly on SIGTERM without leaving a ticket in an inconsistent state

## 11. End-to-end verification

- [ ] 11.1 Write the operations section of `README.md` (bot account and API token on Jira Cloud including renewal, service account on Azure DevOps Server, dedicated OS user, required host tools, how to cancel, retry, and re-queue by label, how to read a transcript) and verify a second person can start the service by following it
- [x] 11.2 Run a real ticket end to end on the Flutter repository (label, pickup, pull request, link on the ticket, build validation started) and verify every label transition and that status and assignee are unchanged
- [ ] 11.3 Run a real ticket that needs a question and verify the comment, `ai-waiting`, that a non-assignee comment is ignored, and that the assignee's reply resumes the same session
- [x] 11.4 Re-queue a ticket with an open pull request by removing `ai-pr-open` after writing a change request as a comment, and verify the change lands on the same pull request and no second one is opened
- [x] 11.5 Run with concurrency 2 on two tickets and verify isolated worktrees and no git lock errors
- [x] 11.6 Force a per-ticket cap failure, a monthly cap failure, and a timeout, and verify `ai-failed`, the reason comment, the recorded cost, and the pushed partial branch
- [x] 11.7 Run `openspec validate jira-coding-agent --strict` and verify it passes

## Workflow follow-up

- Revisit the per-ticket and monthly cap defaults from the data of the first real tickets.
- Archive the change after review.
