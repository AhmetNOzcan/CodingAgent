## Why

The agent may not change any `pubspec.yaml`, so it cannot use a package that already lives in the repository unless the package it works in already depends on it. In both real runs on TradeHub it fell back to a plain Material dialog because the home package does not depend on the package that holds the shared `AppDialog`. A dependency on a package inside the workspace adds no unreviewed code, so the rule is stricter than its purpose requires.

## What Changes

- A change to a workspace member's `pubspec.yaml` is accepted when it only adds dependencies on other packages of the same workspace. Every other change to a `pubspec.yaml` or to `pubspec.lock` still fails the ticket.
- The agent may run `flutter pub get --offline` so its analysis and tests see the new dependency. No other `pub` command becomes available, and the sandbox still has no network.
- Before its checks, the service resolves dependencies again itself, offline, whenever an accepted `pubspec.yaml` change is present.
- The agent's instructions and the README describe the rule.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `pr-delivery`: the protected-path check accepts workspace-internal dependency additions and the service resolves dependencies before the checks.
- `agent-execution`: the agent may run `flutter pub get --offline`.

## Impact

- `src/policy/` (new dependency-change check, shell policy), `src/pipeline/delivery.ts`, `src/workspace/workspace.ts`, `src/agent/prompts.ts`, `src/config.ts` (default allowlist), `README.md`, tests.
- No new runtime dependency and no new setting.
- The `jira-coding-agent` change is not archived yet, so the requirements here are written as additions to its capabilities.
