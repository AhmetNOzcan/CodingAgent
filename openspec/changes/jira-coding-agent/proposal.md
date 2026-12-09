# Proposal

## Why

Small, well-described tickets on the Flutter mobile app still cost a developer a context switch each. A service that picks up tickets a developer has explicitly labelled, does the work in isolation, asks its questions on the ticket, and hands back a pull request lets developers delegate that work and keep review as the only step they must do themselves.

## What Changes

This is a new service; nothing exists yet.

- A long-running Node/TypeScript service, built on the Claude Agent SDK, that polls the self-hosted Jira for tickets labelled `aiagent`.
- Each picked-up ticket gets its own git worktree and branch, created from `develop`, in a local clone of the Flutter repository.
- A Claude agent works on the ticket inside that worktree with a restricted tool allowlist and no credentials.
- The agent can ask a clarifying question; the service posts it as a Jira comment, ends the run, and resumes the same agent session when the ticket's assignee replies.
- When the agent finishes, the service runs `flutter analyze`, checks the diff for protected paths, commits, pushes, and opens a pull request on Azure DevOps Server targeting `develop`. The full test suite runs in the existing CI.
- Progress is shown on the ticket through labels and comments only. The service never transitions ticket status and never changes the assignee.
- Each ticket has a cost cap summed across all of its runs, and each run has a wall-clock timeout.
- State (claims, sessions, costs, transcripts) is stored in Postgres. Concurrency is configurable and defaults to 1.

### Out of scope for the prototype

- Reacting to pull request review comments or CI failures.
- Reading ticket attachments or linked tickets.
- Reminders for unanswered questions.
- Container isolation per agent run (planned for the move from a local machine to a server).
- More than one repository.

## Capabilities

### New Capabilities

- `ticket-intake`: Discovering eligible Jira tickets, claiming them, reflecting state through labels, and reacting to human label changes (cancel, retry).
- `agent-workspace`: Creating, preparing, recovering, and cleaning up the per-ticket git worktree and branch.
- `agent-execution`: Running the coding agent on a ticket, including what it is given, what it is permitted to do, and how a run ends.
- `clarifying-questions`: Posting agent questions to the ticket, waiting without holding a concurrency slot, and resuming on the assignee's reply.
- `pr-delivery`: Verifying finished work, checking protected paths, committing, pushing, opening the pull request, and reporting it on the ticket.
- `run-limits`: Concurrency, per-ticket cost cap, per-run timeout, and the failure behaviour when a limit is hit.

### Modified Capabilities

None.

## Impact

- **New code**: the whole service (this repository is currently empty apart from OpenSpec scaffolding).
- **Dependencies**: `@anthropic-ai/claude-agent-sdk`, a Postgres client, Node.js, Docker Compose for local Postgres.
- **External systems**:
  - Jira Data Center: REST API v2, a bot user with a personal access token, permission to read tickets, edit labels, and comment.
  - Azure DevOps Server: a service account with a personal access token scoped to push branches and create pull requests on the one repository.
  - Claude API: an API key; source code from the Flutter repository is sent to the model.
- **Host requirements**: Flutter SDK, git, network access inward to Jira and Azure DevOps Server and outward to the Claude API.
- **Flutter repository**: no code change required. A `CLAUDE.md` describing test layout, how to run a subset of tests, and any code generation step is a strongly recommended prerequisite owned by the app team.
- **Team process**: developers add `aiagent` to tickets they judge suitable (verifiable without seeing the running app) and must be the assignee to answer questions.
