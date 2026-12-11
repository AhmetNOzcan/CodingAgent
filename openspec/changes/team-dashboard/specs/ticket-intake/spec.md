# Spec Delta

## ADDED Requirements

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
