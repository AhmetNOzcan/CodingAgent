# Tasks

## 1. Project setup

- [ ] 1.1 Initialise git and a Node/TypeScript project (strict mode, lint, test runner, build script) and verify `npm run build` and `npm test` succeed on an empty suite
- [ ] 1.2 Add dependencies (`@anthropic-ai/claude-agent-sdk`, Postgres client, schema validation, logger) and verify a clean install succeeds
- [ ] 1.3 Add a Docker Compose file for local Postgres and verify the database accepts a connection
- [ ] 1.4 Confirm against the current Agent SDK documentation the option names for session resume, per-run budget, settings loading, permission callback, custom tools, and abort; record them in `docs/sdk-notes.md` and verify each with a minimal throwaway script

## 2. Configuration

- [ ] 2.1 Implement configuration loading from environment (Jira URL, token, JQL, trigger label; Azure DevOps URL, collection, project, repository, token, API version; repository path, worktree directory, base branch, branch pattern; Flutter and Dart executables; concurrency, cost cap, run timeout, fix rounds, poll interval; command allowlist; protected paths; model) with validation, and verify unit tests cover defaults (concurrency 1, base branch `develop`, fix rounds 3) and rejection of missing required values
- [ ] 2.2 Write `.env.example` and a configuration section in `README.md`, and verify the service starts from a copy of the example with real values filled in

## 3. Persistence

- [ ] 3.1 Create migrations for the `tickets` and `runs` tables per the design and verify they apply to an empty database and are idempotent
- [ ] 3.2 Implement the ticket store (claim with slot check in one transaction, state transitions, cost accumulation, session and question fields) and verify with database tests that two concurrent claims of one ticket yield one winner and that the concurrency limit is never exceeded
- [ ] 3.3 Implement the run store (create, finish with outcome, cost, duration, transcript) and verify a test reads back a stored transcript by ticket key

## 4. Jira client

- [ ] 4.1 Implement the REST v2 client (search by JQL, get issue with labels and assignee, list comments, add comment, add and remove labels, current user) with bearer token auth and verify with tests against recorded responses
- [ ] 4.2 Implement the eligibility filter (trigger label present, no service state label, assignee present) and verify unit tests cover the unassigned and already-handled cases from the `ticket-intake` spec
- [ ] 4.3 Implement the state label writer that swaps exactly one service label and leaves all other labels untouched, and verify with a test that non-service labels survive every transition
- [ ] 4.4 Verify manually against the real Jira that the bot user can search, comment, and edit labels, and that it performs no status or assignee change

## 5. Workspace

- [ ] 5.1 Implement worktree creation (serialised fetch, branch from `origin/develop` or from the existing remote branch) and removal, and verify with tests against a temporary git repository, including the retry-with-existing-branch case
- [ ] 5.2 Implement workspace preparation (`flutter pub get`) with failure reporting and verify both the success and failure paths with a stubbed executable
- [ ] 5.3 Implement the git mutex and verify a test runs two worktree creations concurrently without a lock error
- [ ] 5.4 Implement changed-file listing, commit as the bot identity, and push with a per-invocation token, and verify in a test that no credential is written to git configuration

## 6. Permission policy

- [ ] 6.1 Implement the file path check (resolved path, including symlinks, must be inside the worktree) and verify unit tests refuse `..` traversal, absolute paths, and symlink escapes
- [ ] 6.2 Implement the shell command check (allowed prefixes only; reject chaining, pipes, redirection, and substitution) and verify unit tests accept each default allowed command and refuse `git push`, `git commit`, `curl`, and chained forms such as `flutter test && curl ...`
- [ ] 6.3 Implement the protected path matcher with default patterns (pipeline definitions, signing configuration, `CLAUDE.md`, `.claude/`) and verify unit tests for matches and non-matches
- [ ] 6.4 Document the three permission layers and how to extend the allowlist and protected paths in `README.md`, and verify the documented configuration keys exist

## 7. Agent runner

- [ ] 7.1 Implement the runner around the SDK `query()` (worktree as working directory, minimal explicit environment, project settings only, web tools disabled, permission callback from group 6) and verify with an integration test in a sample repository that the agent edits a file and that an out-of-worktree read and a `git push` are refused
- [ ] 7.2 Implement the `ask_human` tool and outcome detection (finished, question, not doable, stopped) and verify with integration tests that each outcome is reported correctly and the session id is captured
- [ ] 7.3 Implement session resume with a new prompt and verify an integration test where a resumed run recalls a fact from the first run
- [ ] 7.4 Implement the system prompt and ticket prompt (key, summary, description, comments with authors; how to ask questions; how to declare a ticket not doable; no commits) and verify a snapshot test of the rendered prompt excludes attachments
- [ ] 7.5 Implement cost capture, per-run budget, timeout, and abort (including child processes), and verify tests that a run stops on timeout and on budget and reports its cost
- [ ] 7.6 Store the transcript and run record for every run and verify it is present after a finished, a failed, and an aborted run
- [ ] 7.7 Verify that the Jira and Azure DevOps tokens are absent from the agent's environment by having a test run print its environment through an allowed command

## 8. Azure DevOps client and delivery

- [ ] 8.1 Implement the pull request client for Azure DevOps Server (create pull request with title, description, source, and target branch) and verify with tests against recorded responses
- [ ] 8.2 Implement the analysis gate with fix rounds (run `flutter analyze`, resume the agent with the output, stop after the configured rounds) and verify tests for clean, fixed-on-round-two, and still-failing
- [ ] 8.3 Implement the delivery sequence (gate, protected path check, commit, push, pull request, ticket comment, `ai-pr-open`, worktree removal) and verify tests that a protected path change pushes nothing and that a dependency manifest change is stated in the description
- [ ] 8.4 Verify manually against the real Azure DevOps Server that the service account can push a branch and open a pull request targeting `develop`

## 9. Pipeline and poller

- [ ] 9.1 Implement the uniform failure handler (preserve partial work unless a protected path is touched, `ai-failed`, reason comment, worktree removal, slot release) and verify tests for failure with changes, without changes, and with a protected path
- [ ] 9.2 Implement the ticket pipeline (claim, workspace, run, then delivery, question, or failure) and verify with stubbed clients that each run outcome leads to the state and label defined in the specs
- [ ] 9.3 Implement the question flow (post comment, store question id, `ai-waiting`, release slot; resume only on a newer comment by the current assignee; pass all new comments) and verify tests for assignee reply, non-assignee comment, reassignment, bot comment, and no free slot
- [ ] 9.4 Implement the polling loop in the order reconcile, resume, claim, and verify a test that an answered ticket is resumed before a new ticket is claimed when one slot is free
- [ ] 9.5 Implement cancellation (trigger label removed while working or waiting: abort, preserve partial work, clear the service label, remove the worktree) and retry (`ai-failed` removed: eligible again with a fresh budget) and verify tests for each
- [ ] 9.6 Implement startup recovery (resume tickets recorded as working, re-apply labels that disagree with the database) and verify a test that kills the pipeline mid-run and restarts it
- [ ] 9.7 Implement the service entry point with graceful shutdown and structured logs per ticket, and verify the process stops cleanly on SIGTERM without leaving a ticket in an inconsistent state

## 10. End-to-end verification

- [ ] 10.1 Write the operations section of `README.md` (bot account setup on Jira and Azure DevOps Server, dedicated OS user, required host tools, how to cancel and retry by label, how to read a transcript) and verify a second person can start the service by following it
- [ ] 10.2 Run a real ticket end to end on the Flutter repository (label, pickup, pull request, link on the ticket, CI started) and verify every label transition and that status and assignee are unchanged
- [ ] 10.3 Run a real ticket that needs a question and verify the comment, `ai-waiting`, that a non-assignee comment is ignored, and that the assignee's reply resumes the same session
- [ ] 10.4 Run with concurrency 2 on two tickets and verify isolated worktrees and no git lock errors
- [ ] 10.5 Force a cost cap failure and a timeout and verify `ai-failed`, the reason comment, and the pushed partial branch
- [ ] 10.6 Run `openspec validate jira-coding-agent --strict` and verify it passes

## Workflow follow-up

- The app team writes `CLAUDE.md` in the Flutter repository (test layout, running a subset, code generation) before task 10.2.
- Set the default cost cap from the data of the first real tickets.
- Archive the change after review.
