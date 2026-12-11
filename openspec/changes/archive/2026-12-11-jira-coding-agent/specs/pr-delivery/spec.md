# Spec Delta

## Purpose

Turns the agent's finished work into a pull request on Azure DevOps Server, after the service's own checks, and tells the team on the ticket where to find it.

## ADDED Requirements

### Requirement: Independent check gate
The system SHALL run a configured set of repository checks itself after the agent reports the work finished, by default the checks the repository's pre-commit hook runs (Dart and Flutter static analysis, bloc lint, and the repository's design token, translation string, and convention verification), and SHALL NOT rely on the agent's own statement that checks pass.

#### Scenario: Checks are clean
- **WHEN** every configured check passes
- **THEN** delivery continues

#### Scenario: A check fails and the agent fixes it
- **WHEN** a configured check fails
- **THEN** its output is given to the agent in the same session to fix, and all checks are run again afterwards

#### Scenario: Checks still fail after the allowed rounds
- **WHEN** a check still fails after the configured number of fix rounds (default 3)
- **THEN** the ticket is marked `ai-failed`, the failing output is posted as a comment, and no pull request is opened

### Requirement: Full test suite is left to CI
The system SHALL NOT run the full test suite as a condition for opening a pull request.

#### Scenario: Agent ran only a subset of tests
- **WHEN** the agent ran only the tests it judged relevant and the check gate is clean
- **THEN** the pull request is opened and the full suite runs in the repository's CI

### Requirement: Protected paths
The system SHALL compare the changed files against a configured list of protected path patterns before running the check gate and again before pushing anything, and MUST NOT push the branch or open or update a pull request when a protected path is changed.

#### Scenario: Pipeline definition changed
- **WHEN** the agent's changes include a file matching a protected pattern
- **THEN** nothing is pushed, the ticket is marked `ai-failed`, and a comment lists the protected files that were changed

#### Scenario: Protected file changed during a fix round
- **WHEN** the agent changes a protected file while fixing a failed check
- **THEN** nothing is pushed, the ticket is marked `ai-failed`, and a comment lists the protected files that were changed

#### Scenario: Dependency manifest changed
- **WHEN** the agent's changes include a dependency manifest or the dependency lock file
- **THEN** nothing is pushed, the ticket is marked `ai-failed`, and the comment says dependency changes are not supported

#### Scenario: File changed only by preparation
- **WHEN** a protected file was changed by workspace preparation and not by the agent
- **THEN** it does not count as a protected path change

#### Scenario: No protected file changed
- **WHEN** none of the changed files match a protected pattern
- **THEN** delivery continues

### Requirement: Commit and push by the service
The system SHALL commit the agent's changes and push the ticket's branch itself, using the bot's identity and a commit message that contains the ticket key, SHALL leave out of the commit files that were changed only by workspace preparation, and MUST NOT execute git hooks from the repository clone while doing so.

#### Scenario: Work accepted
- **WHEN** the gate and protected path check pass
- **THEN** a commit authored by the bot identity containing the ticket key in its message exists on the pushed branch

#### Scenario: Preparation changed the lock file
- **WHEN** workspace preparation modified the dependency lock file and the agent did not change it further
- **THEN** the commit does not contain the lock file

#### Scenario: Hook present in the clone
- **WHEN** the repository clone contains a commit or push hook
- **THEN** the service's commit and push complete without running it

### Requirement: Pull request creation
The system SHALL ensure that an active pull request exists on Azure DevOps Server from the ticket's branch to the configured base branch, with the ticket key in the title and a description that summarises the change and links to the ticket, creating one only when none is active for that branch.

#### Scenario: Pull request opened
- **WHEN** the branch has been pushed and no active pull request exists for it
- **THEN** a pull request targeting `main` is created with the ticket key in its title, it is not a draft, and no reviewers were added by the service

#### Scenario: Pull request already open
- **WHEN** the branch has been pushed and an active pull request from it already exists
- **THEN** no second pull request is created and the existing one contains the new commit

#### Scenario: Earlier pull request closed
- **WHEN** the branch has been pushed and its earlier pull request was completed or abandoned
- **THEN** a new pull request is created

#### Scenario: Pull request cannot be created
- **WHEN** pushing or creating the pull request fails after retries
- **THEN** the ticket is marked `ai-failed` and the error is posted as a comment

### Requirement: Result reported on the ticket
The system SHALL post the pull request link as a comment on the ticket and set the state label to `ai-pr-open`.

#### Scenario: Developer checks the ticket
- **WHEN** a pull request has been opened for a ticket
- **THEN** the ticket has a bot comment containing the pull request URL and carries the label `ai-pr-open`

#### Scenario: Existing pull request updated
- **WHEN** the service pushes new work to a branch whose pull request is already open
- **THEN** the ticket has a new bot comment saying the pull request was updated, with its URL, and carries the label `ai-pr-open`
