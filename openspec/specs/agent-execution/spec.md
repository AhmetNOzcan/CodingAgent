# agent-execution Specification

## Purpose

Runs the coding agent on a ticket inside its workspace, defining what the agent is told, what it is permitted to do, the sandbox its commands run in, how a run can end, and what record is kept of it.

## Requirements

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

#### Scenario: Attempt to change a protected file
- **WHEN** the agent tries to create or edit a file that matches a protected path pattern
- **THEN** the action is refused with the reason and the run continues

### Requirement: Command allowlist
The system SHALL allow the agent to run only a configured set of commands, by default Flutter and Dart analysis, test, formatting, fix, and code generation commands, the repository's lint and verification scripts, and read-only git commands, each optionally run from a directory inside the worktree, and SHALL refuse every other action without asking a human.

#### Scenario: Running tests
- **WHEN** the agent runs the project's tests or a subset of them
- **THEN** the command executes in the worktree

#### Scenario: Code generation in one package
- **WHEN** the agent changes into a package directory inside the worktree and runs code generation there
- **THEN** the command executes in that directory

#### Scenario: Changing to a directory outside the worktree
- **WHEN** the agent tries to run an allowed command from a directory outside its worktree
- **THEN** the action is refused and the run continues

#### Scenario: Repository settings allow more than the service does
- **WHEN** the repository's own agent settings allow a command that is not in the service's configured set
- **THEN** the action is refused

#### Scenario: Attempt to push
- **WHEN** the agent tries to run `git push`, `git commit`, or a network download command
- **THEN** the action is refused and the run continues

#### Scenario: Web access
- **WHEN** the agent tries to fetch a web page or search the web
- **THEN** the action is refused

### Requirement: Sandboxed commands
The system SHALL run every command the agent starts, and any program that command starts, inside an operating system sandbox that permits writes only inside the ticket's worktree and configured tool directories, and network access only to configured hosts (by default none, apart from the local machine's loopback interface), and MUST NOT start an agent run when the sandbox cannot be established.

#### Scenario: Test code writes outside the worktree
- **WHEN** a test written by the agent tries to create or change a file outside the worktree and the configured tool directories, including the repository clone's git hooks and git configuration
- **THEN** the write fails

#### Scenario: Test code contacts another host
- **WHEN** a program run by the agent tries to reach a host that is not configured
- **THEN** the connection fails

#### Scenario: Tests that use a local socket
- **WHEN** the agent runs tests whose runner communicates over the loopback interface
- **THEN** the tests run

#### Scenario: Ticket needs a dependency change
- **WHEN** a ticket cannot be completed without adding, removing, or upgrading a dependency
- **THEN** the agent declares the ticket not doable and says which dependency change is needed

#### Scenario: Sandbox unavailable
- **WHEN** the host cannot provide the sandbox
- **THEN** no agent run starts and the ticket fails with that reason

### Requirement: No credentials in the agent's reach
The system MUST NOT expose the Jira token, the Azure DevOps token, or git push credentials to the agent's environment, files, or repository configuration, and MUST deny programs run by the agent read access to the service's own configuration.

#### Scenario: Agent inspects its environment
- **WHEN** the agent reads environment variables or git configuration from within its allowed commands
- **THEN** no Jira or Azure DevOps credential is present

#### Scenario: Agent-written code reads the service's configuration
- **WHEN** a program run by the agent tries to read the service's configuration files
- **THEN** the read fails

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

#### Scenario: Run ends without a declared outcome
- **WHEN** a run ends and the agent has neither asked a question nor declared the work finished or not doable
- **THEN** the ticket is marked `ai-failed` and the comment says the agent did not report an outcome

### Requirement: Recovery after restart
The system SHALL continue every ticket that was being worked on when the service stopped, using the agent's stored session so earlier context is kept, and SHALL start a new session in the same worktree, given the ticket content, the earlier questions and answers, and the current changes, when the stored session is no longer available.

#### Scenario: Service crashes during a run
- **WHEN** the service starts and a ticket is recorded as being worked on with a stored session
- **THEN** the agent session is resumed in the same worktree

#### Scenario: Stored session is gone
- **WHEN** a ticket's stored session cannot be resumed
- **THEN** a new session starts in the same worktree with the ticket content, the earlier questions and answers, and the current changes, and the ticket does not fail for that reason

### Requirement: Run transcript
The system SHALL store the full transcript of every agent run, linked to its ticket, together with the run's outcome, duration, and cost.

#### Scenario: Investigating a failed ticket
- **WHEN** a developer looks up a ticket that ended in `ai-failed`
- **THEN** the transcript, outcome, duration, and cost of each of its runs can be retrieved

### Requirement: The agent can resolve dependencies offline
The default command allowlist SHALL include `flutter pub get --offline`, so the agent can make an added workspace dependency visible to analysis and tests. Every other `flutter pub` and `dart pub` command SHALL remain refused, and the agent's instructions SHALL state which dependency changes are possible.

#### Scenario: Offline resolution is allowed
- **WHEN** the agent runs `flutter pub get --offline`
- **THEN** the command is allowed and runs in the sandbox

#### Scenario: Other pub commands are refused
- **WHEN** the agent runs `flutter pub get`, `flutter pub add <package>` or `dart pub get`
- **THEN** the command is refused with a reason
