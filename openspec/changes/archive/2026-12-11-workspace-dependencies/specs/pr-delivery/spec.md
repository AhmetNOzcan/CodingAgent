## ADDED Requirements

### Requirement: Workspace-internal dependency additions are accepted
The service SHALL accept a change to a workspace member's `pubspec.yaml` when the change only adds dependencies on other members of the same pub workspace, and SHALL treat every other change to a `pubspec.yaml` or to `pubspec.lock` as a change to a protected path. Workspace members and their versions SHALL be read from the last commit of the ticket's branch, not from the agent's uncommitted files.

#### Scenario: Dependency on a workspace member is added
- **WHEN** the agent adds `core_ui: 0.0.1` under `dependencies:` of a member's `pubspec.yaml`, and `core_ui` is a workspace member whose version is `0.0.1`
- **THEN** the change is not treated as a protected-path violation and is included in the commit

#### Scenario: External package is added
- **WHEN** the agent adds a dependency whose name is not a workspace member
- **THEN** the ticket fails, nothing is pushed, and the comment names the file and the reason

#### Scenario: Existing line is changed or removed
- **WHEN** the agent changes or removes any existing line of a `pubspec.yaml`
- **THEN** the ticket fails and nothing is pushed

#### Scenario: Dependency is not a plain version
- **WHEN** the agent adds a workspace member as a `path:`, `git:` or `hosted:` dependency, or with a version other than the member's version or `any`
- **THEN** the ticket fails and nothing is pushed

#### Scenario: Member declared by the agent
- **WHEN** the agent adds a package to the root `pubspec.yaml` workspace list, or creates a new `pubspec.yaml`
- **THEN** the ticket fails and nothing is pushed

### Requirement: Dependencies are resolved by the service before its checks
When an accepted `pubspec.yaml` change is present, the service SHALL resolve dependencies itself, without network access to package hosts, before each run of its checks, and SHALL NOT count files changed by that resolution as the agent's work. A failed resolution SHALL be handled like a failing check.

#### Scenario: Checks run on resolved dependencies
- **WHEN** the agent's work includes an accepted `pubspec.yaml` change
- **THEN** the service resolves dependencies offline before running its checks

#### Scenario: Resolution fails
- **WHEN** the service's resolution fails
- **THEN** the output is given to the agent in a fix round, and the ticket fails when no fix rounds are left
