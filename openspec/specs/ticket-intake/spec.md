# ticket-intake Specification

## Purpose

Decides which Jira tickets the service works on, makes sure each is worked on once, and keeps the ticket's labels in step with what the service is doing so the team can see and steer it.

## Requirements

### Requirement: Eligible ticket discovery
The system SHALL periodically search Jira using a configurable query and treat a ticket as eligible only when it carries the trigger label (default `aiagent`), carries none of the service's state labels, and has an assignee.

#### Scenario: Labelled and assigned ticket is found
- **WHEN** a ticket has the label `aiagent`, no service state label, and an assignee
- **THEN** the ticket is eligible for pickup on the next poll

#### Scenario: Unassigned ticket is skipped
- **WHEN** a ticket has the label `aiagent` but no assignee
- **THEN** the service does not claim it, adds no label, and posts no comment

#### Scenario: Ticket already handled is not picked again
- **WHEN** a ticket has `aiagent` together with `ai-working`, `ai-waiting`, `ai-pr-open`, or `ai-failed`
- **THEN** the service does not start new work on it

### Requirement: Exclusive claim
The system SHALL claim an eligible ticket before starting work on it, and SHALL guarantee that a ticket is worked on by at most one agent run at a time, including when more than one service instance is running.

#### Scenario: Claim marks the ticket
- **WHEN** the service claims a ticket
- **THEN** the ticket gains the label `ai-working`

#### Scenario: Two instances see the same ticket
- **WHEN** two service instances find the same eligible ticket in the same poll interval
- **THEN** exactly one of them starts work on it

#### Scenario: No free slot
- **WHEN** an eligible ticket is found and the concurrency limit is already reached
- **THEN** the ticket is left unclaimed and unlabelled until a slot is free

#### Scenario: Monthly budget exhausted
- **WHEN** an eligible ticket is found and the monthly budget is exhausted
- **THEN** the ticket is left unclaimed and unlabelled, and no comment is posted, until budget is available

### Requirement: State labels
The system SHALL show a ticket's state with exactly one of the labels `ai-working`, `ai-waiting`, `ai-pr-open`, or `ai-failed` from the moment it is claimed, and SHALL leave the trigger label in place.

#### Scenario: State changes replace the label
- **WHEN** a ticket moves from being worked on to waiting for an answer
- **THEN** `ai-working` is removed and `ai-waiting` is added

#### Scenario: Trigger label is preserved
- **WHEN** the service changes a ticket's state label
- **THEN** the label `aiagent` and all labels not owned by the service are unchanged

### Requirement: Ticket workflow is left to humans
The system MUST NOT transition a ticket's status and MUST NOT change its assignee.

#### Scenario: Work completes
- **WHEN** the service opens a pull request for a ticket
- **THEN** the ticket's status and assignee are the same as before the service picked it up

### Requirement: Cancellation by removing the trigger label
The system SHALL stop working on a ticket when the trigger label is removed while the ticket is being worked on or waiting for an answer.

#### Scenario: Label removed during a run
- **WHEN** `aiagent` is removed from a ticket labelled `ai-working`
- **THEN** the agent run is stopped, the service's state label is removed, and no pull request is opened

#### Scenario: Label removed while waiting
- **WHEN** `aiagent` is removed from a ticket labelled `ai-waiting`
- **THEN** the service's state label is removed and later replies on the ticket do not resume the agent

### Requirement: Retry by removing the failed label
The system SHALL treat a ticket as eligible again when `ai-failed` is removed and the trigger label is still present.

#### Scenario: Developer asks for a retry
- **WHEN** a developer removes `ai-failed` from a ticket that still has `aiagent` and an assignee
- **THEN** the service claims the ticket again on a later poll and starts a new agent session

### Requirement: Re-queue by removing the pull request label
The system SHALL treat a ticket as eligible again when `ai-pr-open` is removed and the trigger label is still present, and SHALL continue it on the ticket's existing branch with the comments added since the pull request was reported.

#### Scenario: Reviewer wants changes
- **WHEN** a developer writes a change request as a ticket comment and removes `ai-pr-open` from a ticket that still has `aiagent` and an assignee
- **THEN** the service claims the ticket again on a later poll, the agent continues from the ticket's branch with its earlier context and receives the new comments, and the label is `ai-working`

#### Scenario: Label removed without a comment
- **WHEN** a developer removes `ai-pr-open` without adding a comment
- **THEN** the ticket is claimed again and the agent can ask what should change

#### Scenario: Trigger label removed from a ticket with a pull request
- **WHEN** `aiagent` is removed from a ticket labelled `ai-pr-open`
- **THEN** the service does nothing further on the ticket and leaves the pull request as it is

### Requirement: Service labels are restored
The system SHALL put back a state label that was removed by hand from a ticket that is being worked on or waiting for an answer while the trigger label is still present.

#### Scenario: Working label removed by hand
- **WHEN** a person removes `ai-working` from a ticket the service is working on and leaves `aiagent`
- **THEN** the label is added again on a later poll and the agent run is not affected

#### Scenario: Waiting label removed by hand
- **WHEN** a person removes `ai-waiting` from a ticket that is waiting for an answer and leaves `aiagent`
- **THEN** the label is added again on a later poll and the ticket is not claimed as new work

### Requirement: Ticket title is recorded
The service SHALL record a ticket's title as it is in Jira when it claims the ticket, and SHALL replace the recorded title each time the ticket is claimed again. A title change in Jira between claims SHALL NOT be followed.

#### Scenario: New ticket is claimed
- **WHEN** the service claims a ticket whose title in Jira is "Add retry to order sync"
- **THEN** that title is recorded with the ticket

#### Scenario: Ticket is claimed again after a rename
- **WHEN** a ticket's title was changed in Jira and the ticket is then retried or re-queued
- **THEN** the recorded title is the new one

#### Scenario: Ticket claimed before titles were recorded
- **WHEN** a ticket was claimed before this requirement took effect and has not been claimed since
- **THEN** it has no recorded title and the service works on it as before
