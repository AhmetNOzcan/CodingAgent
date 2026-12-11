## 1. Dependency change check

- [x] 1.1 Add the pure check for a `pubspec.yaml` change (only added lines, workspace member name, version or `any`, right section) and the reader of workspace members, with unit tests for each accepted and refused case
- [x] 1.2 Add `fileAtHead` and `refreshDependencies` to the workspace (offline resolution, preparation record extended), with tests

## 2. Delivery

- [x] 2.1 Apply the check in delivery before each run of the checks and before the commit, resolve dependencies before the checks, and turn a failed resolution into a check failure; update the failure comment; pipeline tests for accepted, refused and failed-resolution cases

## 3. Agent

- [x] 3.1 Allow exactly `flutter pub get --offline` in the shell policy and default allowlist, keep other pub commands refused, with tests
- [x] 3.2 Update the agent's instructions and the README

## 4. Verification

- [x] 4.1 Run typecheck, lint, all tests and `openspec validate workspace-dependencies --strict`
- [x] 4.2 Run a real ticket on TradeHub that needs a workspace dependency and verify the pull request contains the `pubspec.yaml` change
