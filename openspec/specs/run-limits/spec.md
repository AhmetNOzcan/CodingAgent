# run-limits Specification

## Purpose

Bounds how much the service does at once and how much time and money a single ticket can consume, how much money all tickets together can consume in a month, and defines one consistent way for a ticket to fail when a bound is reached.

## Requirements

### Requirement: Concurrency limit
The system SHALL run at most a configured number of agent runs at the same time (default 1), counting only tickets being worked on and not tickets waiting for an answer.

#### Scenario: Default concurrency
- **WHEN** no concurrency value is configured and one ticket is being worked on
- **THEN** no second agent run starts until the first run ends

#### Scenario: Higher concurrency
- **WHEN** concurrency is set to 3 and five tickets are eligible
- **THEN** three are worked on at once and the other two stay unclaimed

### Requirement: Per-ticket cost cap
The system SHALL track the cost of every agent run, sum it per ticket across all runs since the ticket was last claimed, and stop work on a ticket when the configured cap is reached.

#### Scenario: Cap reached in one run
- **WHEN** a run's cost brings the ticket's total to the cap
- **THEN** the run is stopped and the ticket fails with the amount spent stated in the comment

#### Scenario: Cost carried across questions
- **WHEN** a ticket spent part of its cap before asking a question and is then resumed
- **THEN** the resumed run can spend only the remainder

#### Scenario: Retry gets a fresh budget
- **WHEN** a developer removes `ai-failed` and the ticket is claimed again
- **THEN** the ticket's cost total starts from zero

#### Scenario: Re-queue gets a fresh budget
- **WHEN** a developer removes `ai-pr-open` and the ticket is claimed again
- **THEN** the ticket's cost total starts from zero

#### Scenario: Stopped run is still counted
- **WHEN** a run is stopped by the timeout, a cost cap, or a cancellation
- **THEN** the cost incurred up to the stop is included in the ticket's total and in the month's total

### Requirement: Monthly budget
The system SHALL sum the cost of all agent runs of all tickets in the current calendar month, in a configured time zone (default UTC), and SHALL NOT start or resume an agent run while that sum has reached the configured monthly cap.

#### Scenario: Budget exhausted before a run starts
- **WHEN** the month's spend has reached the monthly cap and an eligible or answered ticket exists
- **THEN** no agent run is started for it

#### Scenario: Run limited by the smaller remainder
- **WHEN** a run starts for a ticket with 10 left of its own cap while the month has 4 left
- **THEN** the run can spend at most 4

#### Scenario: Monthly cap reached during a run
- **WHEN** a run's cost brings the month's spend to the monthly cap
- **THEN** the run is stopped and the ticket fails with the monthly budget stated as the reason in the comment

#### Scenario: New month
- **WHEN** a new calendar month begins in the configured time zone
- **THEN** the month's spend counts from zero and tickets held back by the budget are picked up on a later poll

#### Scenario: Retry does not reset the month
- **WHEN** a developer removes `ai-failed` and the ticket is claimed again
- **THEN** the ticket's own total starts from zero and the month's spend still includes the ticket's earlier runs

### Requirement: Per-run timeout
The system SHALL stop an agent run that exceeds a configured wall-clock duration.

#### Scenario: Hung test run
- **WHEN** a run has been active longer than the configured timeout
- **THEN** the run and any command it started are stopped and the ticket fails with the timeout stated in the comment

### Requirement: Uniform failure handling
The system SHALL handle every failure the same way: set the state label to `ai-failed`, post a comment stating the reason, free the concurrency slot, and open no pull request.

#### Scenario: Any failure
- **WHEN** a ticket fails for any reason
- **THEN** it carries `ai-failed`, has a bot comment explaining why, and no longer occupies a slot

### Requirement: Partial work is preserved
The system SHALL commit and push a failed or cancelled ticket's changes to its branch, without opening a pull request, when changes exist and no protected path is changed, and SHALL name the branch in its comment.

#### Scenario: Cost cap hit with work in progress
- **WHEN** a ticket fails with uncommitted changes that touch no protected path
- **THEN** the changes are pushed to the ticket's branch and the failure comment names that branch

#### Scenario: Failed work touches a protected path
- **WHEN** a ticket fails and its changes include a protected path
- **THEN** nothing is pushed and the failure comment says the work was not preserved and why
