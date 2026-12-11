## ADDED Requirements

### Requirement: The agent can resolve dependencies offline
The default command allowlist SHALL include `flutter pub get --offline`, so the agent can make an added workspace dependency visible to analysis and tests. Every other `flutter pub` and `dart pub` command SHALL remain refused, and the agent's instructions SHALL state which dependency changes are possible.

#### Scenario: Offline resolution is allowed
- **WHEN** the agent runs `flutter pub get --offline`
- **THEN** the command is allowed and runs in the sandbox

#### Scenario: Other pub commands are refused
- **WHEN** the agent runs `flutter pub get`, `flutter pub add <package>` or `dart pub get`
- **THEN** the command is refused with a reason
