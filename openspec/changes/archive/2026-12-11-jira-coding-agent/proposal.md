# Proposal

## Why

Small, well-described tickets on the Flutter mobile app still cost a developer a context switch each. A service that picks up tickets a developer has explicitly labelled, does the work in isolation, asks its questions on the ticket, and hands back a pull request lets developers delegate that work and keep review as the only step they must do themselves.

## What Changes

This is a new service; nothing exists yet.

- A long-running Node/TypeScript service, built on the Claude Agent SDK, that polls Jira Cloud for tickets labelled `aiagent`.
- Each picked-up ticket gets its own git worktree and branch, created from `main`, in a local clone of the Flutter repository.
- A Claude agent works on the ticket inside that worktree. Its commands run in an OS sandbox (writes only inside the worktree, network only to the package registry), behind a command allowlist, and without Jira or Azure DevOps credentials.
- The agent can ask a clarifying question; the service posts it as a Jira comment, ends the run, and resumes the same agent session when the ticket's assignee replies.
- When the agent finishes, the service checks the diff for protected paths, runs the same checks the repository's pre-commit hook runs, commits, pushes, and opens a pull request on Azure DevOps Server targeting `main`, or updates the pull request that is already open for the ticket. The full test suite runs in the existing CI.
- A developer can send a ticket back to the agent after a pull request is open by removing `ai-pr-open` and writing what to change as a Jira comment.
- Progress is shown on the ticket through labels and comments only. The service never transitions ticket status and never changes the assignee.
- Each ticket has a cost cap summed across all of its runs, all tickets together share a monthly cost cap, and each run has a wall-clock timeout.
- State (claims, sessions, costs, transcripts) is stored in Postgres. Concurrency is configurable and defaults to 1.

### Out of scope for the prototype

- Reading pull request review comments or CI results. Change requests reach the agent as Jira comments.
- Tracking whether a pull request was merged or abandoned.
- Reading ticket attachments or linked tickets.
- Reminders for unanswered questions.
- Container isolation per agent run (planned for the move from a local machine to a server; the local phase uses the SDK's OS sandbox).
- More than one repository.

## Capabilities

### New Capabilities

- `ticket-intake`: Discovering eligible Jira tickets, claiming them, reflecting state through labels, and reacting to human label changes (cancel, retry, re-queue after a pull request).
- `agent-workspace`: Creating, preparing, recovering, and cleaning up the per-ticket git worktree and branch.
- `agent-execution`: Running the coding agent on a ticket, including what it is given, what it is permitted to do, the sandbox its commands run in, and how a run ends.
- `clarifying-questions`: Posting agent questions to the ticket, waiting without holding a concurrency slot, and resuming on the assignee's reply.
- `pr-delivery`: Checking protected paths, verifying finished work with the repository's own checks, committing, pushing, opening or updating the pull request, and reporting it on the ticket.
- `run-limits`: Concurrency, per-ticket cost cap, monthly cost cap across all tickets, per-run timeout, and the failure behaviour when a limit is hit.

### Modified Capabilities

None.

## Impact

- **New code**: the whole service (this repository is currently empty apart from OpenSpec scaffolding).
- **Dependencies**: `@anthropic-ai/claude-agent-sdk`, a Postgres client, Node.js, Docker Compose for local Postgres.
- **External systems**:
  - Jira Cloud: REST API, a bot account authenticated with its email address and an API token, permission to read tickets, edit labels, and comment.
  - Azure DevOps Server 2022: a service account with a personal access token scoped to push branches and create pull requests on the one repository.
  - Claude API: an API key; source code from the Flutter repository is sent to the model.
- **Host requirements**: macOS or Linux (required by the sandbox), the Flutter SDK version the repository pins, the `bloc` command line tool, git, and network access to Jira Cloud, Azure DevOps Server, the package registry, and the Claude API.
- **Flutter repository**: no code change required. Its existing `CLAUDE.md` and project skills are used as they are.
- **Team process**: developers add `aiagent` to tickets they judge suitable (verifiable without seeing the running app) and must be the assignee to answer questions.
