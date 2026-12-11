# status-dashboard Specification

## Purpose

Gives the team a read-only web view of which tickets the service has picked up, where each one stands, and what the agent has cost, without access to the service's database or credentials.

## Requirements

### Requirement: Ticket overview
The dashboard SHALL list the tickets the service has picked up, most recently changed first, each with its key linked to the ticket in Jira, its title, its state, when it was claimed and last changed, and a link to its pull request when it has one. States SHALL be shown in words: working, waiting for an answer, pull request open, failed, cancelled.

#### Scenario: Ticket being worked on
- **WHEN** a ticket is being worked on
- **THEN** the dashboard shows it as working, with how long its current run has been going and how many fix rounds it has used

#### Scenario: Ticket with a pull request
- **WHEN** a ticket has an open pull request recorded
- **THEN** the dashboard shows it as pull request open with a link to the pull request, and does not show the pull request's status on Azure DevOps

#### Scenario: Ticket without a recorded title
- **WHEN** a ticket was claimed before titles were recorded
- **THEN** the dashboard shows its key without a title

#### Scenario: Nothing picked up yet
- **WHEN** the service has not picked up any ticket
- **THEN** the dashboard says so instead of showing an empty table

### Requirement: Filter by state
The dashboard SHALL let a viewer limit the list to tickets in one state, and SHALL show how many tickets are in each state. When the list is longer than the dashboard's limit, it SHALL show the most recently changed tickets and say that older ones are left out.

#### Scenario: Viewer filters on failed tickets
- **WHEN** a viewer selects the failed state
- **THEN** only failed tickets are listed, and the counts for the other states stay visible

#### Scenario: Unknown state is requested
- **WHEN** a request names a state that does not exist
- **THEN** the dashboard shows the unfiltered list

### Requirement: Spend per ticket
The dashboard SHALL show for each ticket the total cost of all its runs, including a run in progress. For a ticket that is being worked on or waiting, it SHALL also show the cost since the ticket was last claimed against the per-ticket cap.

#### Scenario: Ticket was retried
- **WHEN** a ticket failed after costing $4, was retried, and has cost $2 since
- **THEN** the dashboard shows a total of $6 for the ticket, and $2 against the per-ticket cap while it is being worked on

#### Scenario: Run in progress
- **WHEN** a run is in progress and has cost $1.20 so far
- **THEN** the ticket's total includes that $1.20

### Requirement: Overall spend
The dashboard SHALL show the spend of the current calendar month against the monthly cap, the total spend of all time, and the spend of each of the last 30 days. Months and days SHALL start in the configured budget time zone, and a run SHALL count towards the day and month in which it started.

#### Scenario: Month in progress
- **WHEN** runs started this month have cost $41.20 and the monthly cap is $200
- **THEN** the dashboard shows $41.20 of $200 for the month

#### Scenario: Day without runs
- **WHEN** no run started on one of the last 30 days
- **THEN** that day is shown with a spend of zero

### Requirement: Failure reasons are shortened
The dashboard SHALL show only the first line of a failed ticket's failure reason, cut to a fixed length, and SHALL NOT show the output of the repository's checks that the full reason contains.

#### Scenario: Checks failed
- **WHEN** a ticket failed because the repository's checks still failed after the fix rounds
- **THEN** the dashboard shows the sentence that says so and none of the check output

### Requirement: Read-only
The dashboard SHALL NOT change any ticket, run, label or comment, and SHALL NOT offer any action on a ticket. It SHALL answer only read requests and refuse every other request method.

#### Scenario: Write request is sent
- **WHEN** a client sends a request with a method other than GET or HEAD
- **THEN** the dashboard refuses it and nothing changes

#### Scenario: Database role cannot write
- **WHEN** the dashboard runs with a database role that can only read
- **THEN** every page works

### Requirement: Separate process without the service's credentials
The dashboard SHALL run as a process separate from the service, SHALL start and serve pages whether or not the service is running, and SHALL need no Jira, Azure DevOps or Claude credential. It SHALL NOT read or serve run transcripts.

#### Scenario: Service is stopped
- **WHEN** the service is not running and the database is reachable
- **THEN** the dashboard still shows the tickets and spend as last recorded

#### Scenario: Role without access to transcripts
- **WHEN** the dashboard's database role is not allowed to read run transcripts
- **THEN** every page works

#### Scenario: Started with only its own settings
- **WHEN** the dashboard is started with its own settings and none of the service's credentials
- **THEN** it starts and serves pages

### Requirement: Open to the internal network without login
The dashboard SHALL serve its pages without asking for credentials, on a configurable address and port. A missing or invalid setting SHALL stop the start with a message that names the setting.

#### Scenario: Team member opens the dashboard
- **WHEN** someone on the network opens the dashboard's address
- **THEN** the page is shown without a login

#### Scenario: Required setting is missing
- **WHEN** the dashboard is started without its database setting
- **THEN** it exits with a message naming the setting and does not listen

### Requirement: Ticket text is shown as text
The dashboard SHALL present ticket titles, failure reasons and every other stored value as plain text, and SHALL make a pull request link clickable only when it is an `http` or `https` address.

#### Scenario: Title contains markup
- **WHEN** a ticket's title contains `<script>` or other HTML
- **THEN** the page shows those characters literally and runs nothing

#### Scenario: Stored link is not a web address
- **WHEN** a stored pull request link does not start with `http://` or `https://`
- **THEN** it is not rendered as a link

### Requirement: Page stays current
The dashboard's page SHALL refresh itself at a fixed interval without any action from the viewer, and SHALL show when its data was read.

#### Scenario: Ticket changes state
- **WHEN** a ticket's state changes while a viewer has the page open
- **THEN** the page shows the new state after the next refresh

### Requirement: Database problems are reported
When the dashboard cannot read the database, or the database does not yet have the structure the dashboard needs, it SHALL answer with an error page that says so, SHALL keep running, and SHALL NOT show connection details.

#### Scenario: Database is unreachable
- **WHEN** the database cannot be reached
- **THEN** the dashboard answers with an error page and works again once the database is back

#### Scenario: Service has not been upgraded
- **WHEN** the database lacks the ticket title column because the upgraded service has not started yet
- **THEN** the dashboard answers with an error page saying the service must be started first
