# Spec Delta

## Purpose

Runs the coding agent on a ticket inside its workspace, defining what the agent is told, what it is permitted to do, how a run can end, and what record is kept of it.

## ADDED Requirements

### Requirement: Ticket content given to the agent
The system SHALL give the agent the ticket's key, summary, description, and the text of all its comments with their authors, and SHALL NOT give it attachments or linked tickets.

#### Scenario: Ticket with comments and a screenshot
- **WHEN** a run starts for a ticket that has three comments and an attached image
- **THEN** the agent receives the summary, description, and the three comments, and does not receive the image

### Requirement: Project guidance
The system SHALL make the repository's own agent guidance file (`CLAUDE.md`) available to the agent when the file exists in the worktree.

#### Scenario: Guidance file present
- **WHEN** the worktree contains a `CLAUDE.md`
- **THEN** its content is part of the agent's instructions for the run

#### Scenario: Guidance file absent
- **WHEN** the worktree contains no `CLAUDE.md`
- **THEN** the run proceeds without it

### Requirement: File access confined to the workspace
The system SHALL allow the agent to read, search, create, and edit files only inside its ticket's worktree.

#### Scenario: Attempt to read outside the worktree
- **WHEN** the agent tries to read or write a path outside its worktree
- **THEN** the action is refused and the run continues

### Requirement: Command allowlist
The system SHALL allow the agent to run only a configured set of commands, by default Flutter and Dart analysis, test, formatting, fix, dependency, and code generation commands plus read-only git commands, and SHALL refuse every other action without asking a human.

#### Scenario: Running tests
- **WHEN** the agent runs the project's tests or a subset of them
- **THEN** the command executes in the worktree

#### Scenario: Attempt to push
- **WHEN** the agent tries to run `git push`, `git commit`, or a network download command
- **THEN** the action is refused and the run continues

#### Scenario: Web access
- **WHEN** the agent tries to fetch a web page or search the web
- **THEN** the action is refused

### Requirement: No credentials in the agent's reach
The system MUST NOT expose the Jira token, the Azure DevOps token, or git push credentials to the agent's environment, files, or repository configuration.

#### Scenario: Agent inspects its environment
- **WHEN** the agent reads environment variables or git configuration from within its allowed commands
- **THEN** no Jira or Azure DevOps credential is present

### Requirement: Run outcomes
The system SHALL end every agent run in exactly one of these outcomes: work finished, question asked, ticket declared not doable, or run stopped by a limit or cancellation.

#### Scenario: Agent finishes with changes
- **WHEN** the agent reports the work is finished and the worktree contains changes
- **THEN** the ticket proceeds to pull request delivery

#### Scenario: Agent finishes with no changes
- **WHEN** the agent reports the work is finished and the worktree contains no changes
- **THEN** the ticket is marked `ai-failed`, the agent's explanation is posted as a comment, and no pull request is opened

#### Scenario: Agent declares the ticket not doable
- **WHEN** the agent states it cannot complete the ticket
- **THEN** the ticket is marked `ai-failed` and the agent's explanation is posted as a comment

### Requirement: Recovery after restart
The system SHALL continue every ticket that was being worked on when the service stopped, using the agent's stored session so earlier context is kept.

#### Scenario: Service crashes during a run
- **WHEN** the service starts and a ticket is recorded as being worked on with a stored session
- **THEN** the agent session is resumed in the same worktree

### Requirement: Run transcript
The system SHALL store the full transcript of every agent run, linked to its ticket, together with the run's outcome, duration, and cost.

#### Scenario: Investigating a failed ticket
- **WHEN** a developer looks up a ticket that ended in `ai-failed`
- **THEN** the transcript, outcome, duration, and cost of each of its runs can be retrieved
