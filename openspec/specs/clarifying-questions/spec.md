# clarifying-questions Specification

## Purpose

Lets the agent ask the ticket's assignee a question through Jira comments and continue its work, with its earlier context intact, once the assignee answers, however long that takes.

## Requirements

### Requirement: Question posted on the ticket
The system SHALL post the agent's question as a comment on the ticket, marked as automated, end the agent run, and set the ticket's state label to `ai-waiting`.

#### Scenario: Agent asks a question
- **WHEN** the agent asks a clarifying question during a run
- **THEN** the question appears on the ticket as a comment marked as automated, the run ends, and `ai-working` is replaced by `ai-waiting`

### Requirement: Waiting does not hold a slot
The system SHALL free the concurrency slot of a ticket that is waiting for an answer.

#### Scenario: Slot reused while waiting
- **WHEN** concurrency is 1, one ticket is labelled `ai-waiting`, and another eligible ticket exists
- **THEN** the service claims and works on the other ticket

### Requirement: Only the assignee's reply resumes the agent
The system SHALL resume a waiting ticket only when a comment newer than the question exists that the service did not post itself and whose author is the ticket's assignee at the time of checking.

#### Scenario: Assignee replies
- **WHEN** the assignee comments on a ticket labelled `ai-waiting` after the question
- **THEN** the ticket is resumed on a later poll

#### Scenario: Someone else comments
- **WHEN** a user who is not the assignee comments after the question
- **THEN** the ticket stays `ai-waiting`

#### Scenario: Ticket reassigned while waiting
- **WHEN** the ticket is reassigned after the question and the new assignee comments
- **THEN** the ticket is resumed

#### Scenario: Service's own comment
- **WHEN** the only comments newer than the question were posted by the service
- **THEN** the ticket stays `ai-waiting`

#### Scenario: Service and assignee share an account
- **WHEN** the service posts with the same Jira account as the ticket's assignee, and the assignee then writes a reply
- **THEN** the service's own comments do not resume the ticket and the assignee's reply does

### Requirement: Resume with prior context
The system SHALL resume the same agent session in the same worktree, give the agent every comment added since its question with each comment's author, and set the state label back to `ai-working`. When the session is no longer available, the system SHALL instead start a new session in the same worktree, given the ticket content, the earlier questions and answers, and the current changes.

#### Scenario: Session expired during a long wait
- **WHEN** a waiting ticket is resumed and its stored session can no longer be resumed
- **THEN** a new session starts in the same worktree with the ticket content, every earlier question and answer, and the current changes, and the label is `ai-working`

#### Scenario: Resume after an answer
- **WHEN** a waiting ticket is resumed
- **THEN** the agent continues with its earlier conversation and file changes, receives the new comments, and the label is `ai-working`

#### Scenario: Resume when no slot is free
- **WHEN** a waiting ticket has an assignee reply and the concurrency limit is reached
- **THEN** the ticket stays `ai-waiting` until a slot is free and is then resumed

#### Scenario: Resume when the monthly budget is exhausted
- **WHEN** a waiting ticket has an assignee reply and the monthly budget is exhausted
- **THEN** the ticket stays `ai-waiting` until budget is available and is then resumed

#### Scenario: Reply does not answer the question
- **WHEN** the resumed agent still lacks the information it needs
- **THEN** it can ask a further question and the ticket returns to `ai-waiting`

### Requirement: Unanswered questions wait indefinitely
The system SHALL keep a ticket in `ai-waiting` until the assignee replies or the ticket is cancelled, without reminders or timeouts.

#### Scenario: No reply for a long time
- **WHEN** a question has had no assignee reply for several weeks
- **THEN** the ticket is still `ai-waiting`, its worktree still exists, and the service has posted no further comment
