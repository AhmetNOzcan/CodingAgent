# agent-workspace Specification

## Purpose

Gives every ticket its own isolated, ready-to-use copy of the Flutter repository on its own branch, and removes that copy when the ticket's work ends.

## Requirements

### Requirement: One worktree and branch per ticket
The system SHALL create a separate git worktree for each claimed ticket on a branch whose name contains the ticket key (default pattern `ai/<TICKET-KEY>`).

#### Scenario: New ticket
- **WHEN** a ticket with no existing service branch is claimed
- **THEN** a worktree is created on a new branch starting from the latest fetched state of the configured base branch (default `main`)

#### Scenario: Retry or re-queue with earlier work
- **WHEN** a ticket is claimed and its service branch already exists on the remote
- **THEN** the worktree is created from the latest fetched state of that branch, including commits others pushed to it, so earlier work is kept

#### Scenario: Tickets in parallel
- **WHEN** two tickets are being worked on at the same time
- **THEN** each has its own worktree and file changes in one are not visible in the other

### Requirement: Workspace preparation
The system SHALL fetch the project's dependencies in the worktree before the agent starts, SHALL record which tracked files that step changed, and SHALL fail the ticket if preparation does not succeed.

#### Scenario: Preparation succeeds
- **WHEN** a worktree has been created
- **THEN** dependencies are fetched and the agent starts only after that completes

#### Scenario: Preparation changes tracked files
- **WHEN** fetching dependencies modifies files that are under version control
- **THEN** those files and their content are recorded so they can be told apart from the agent's changes

#### Scenario: Preparation fails
- **WHEN** fetching dependencies fails
- **THEN** no agent run is started and the ticket is marked failed with the error output in a comment

### Requirement: Workspace survives waiting and restarts
The system SHALL keep a ticket's worktree while the ticket is being worked on or waiting for an answer, and SHALL reuse it after a service restart.

#### Scenario: Ticket is waiting for an answer
- **WHEN** a ticket is labelled `ai-waiting`
- **THEN** its worktree and uncommitted changes remain on disk

#### Scenario: Service restarts mid-work
- **WHEN** the service starts and finds a ticket recorded as being worked on
- **THEN** it continues in the ticket's existing worktree rather than creating a new one

### Requirement: Workspace cleanup
The system SHALL remove a ticket's worktree when the ticket reaches a pull request, fails, or is cancelled, and SHALL keep the branch.

#### Scenario: Pull request opened
- **WHEN** a pull request has been opened for a ticket
- **THEN** the worktree is removed and the branch remains

#### Scenario: Cancelled before any change
- **WHEN** a ticket is cancelled and the agent made no file changes
- **THEN** the worktree is removed and no branch is left on the remote
