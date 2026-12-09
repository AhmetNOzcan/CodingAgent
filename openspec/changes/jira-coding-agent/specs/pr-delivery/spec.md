# Spec Delta

## Purpose

Turns the agent's finished work into a pull request on Azure DevOps Server, after the service's own checks, and tells the team on the ticket where to find it.

## ADDED Requirements

### Requirement: Independent static analysis gate
The system SHALL run the project's static analysis itself after the agent reports the work finished, and SHALL NOT rely on the agent's own statement that checks pass.

#### Scenario: Analysis is clean
- **WHEN** static analysis reports no issues
- **THEN** delivery continues

#### Scenario: Analysis fails and the agent fixes it
- **WHEN** static analysis reports issues
- **THEN** the output is given to the agent in the same session to fix, and analysis is run again afterwards

#### Scenario: Analysis still fails after the allowed rounds
- **WHEN** static analysis still reports issues after the configured number of fix rounds (default 3)
- **THEN** the ticket is marked `ai-failed`, the analysis output is posted as a comment, and no pull request is opened

### Requirement: Full test suite is left to CI
The system SHALL NOT run the full test suite as a condition for opening a pull request.

#### Scenario: Agent ran only a subset of tests
- **WHEN** the agent ran only the tests it judged relevant and static analysis is clean
- **THEN** the pull request is opened and the full suite runs in the repository's CI

### Requirement: Protected paths
The system SHALL compare the changed files against a configured list of protected path patterns before pushing anything, and MUST NOT push the branch or open a pull request when a protected path is changed.

#### Scenario: Pipeline definition changed
- **WHEN** the agent's changes include a file matching a protected pattern
- **THEN** nothing is pushed, the ticket is marked `ai-failed`, and a comment lists the protected files that were changed

#### Scenario: No protected file changed
- **WHEN** none of the changed files match a protected pattern
- **THEN** delivery continues

### Requirement: Commit and push by the service
The system SHALL commit the agent's changes and push the ticket's branch itself, using the bot's identity and a commit message that contains the ticket key.

#### Scenario: Work accepted
- **WHEN** the gate and protected path check pass
- **THEN** a commit authored by the bot identity containing the ticket key in its message exists on the pushed branch

### Requirement: Pull request creation
The system SHALL open a pull request on Azure DevOps Server from the ticket's branch to the configured base branch, with the ticket key in the title and a description that summarises the change and links to the ticket.

#### Scenario: Pull request opened
- **WHEN** the branch has been pushed
- **THEN** a pull request targeting `develop` exists with the ticket key in its title, and no reviewers were added by the service

#### Scenario: Dependencies changed
- **WHEN** the changes modify the project's dependency manifest
- **THEN** the pull request description states this explicitly

#### Scenario: Pull request cannot be created
- **WHEN** pushing or creating the pull request fails after retries
- **THEN** the ticket is marked `ai-failed` and the error is posted as a comment

### Requirement: Result reported on the ticket
The system SHALL post the pull request link as a comment on the ticket and set the state label to `ai-pr-open`.

#### Scenario: Developer checks the ticket
- **WHEN** a pull request has been opened for a ticket
- **THEN** the ticket has a bot comment containing the pull request URL and carries the label `ai-pr-open`
