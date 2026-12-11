## Context

`**/pubspec.yaml` and `pubspec.lock` are protected paths. The service's checks (`dart analyze`, `flutter analyze`, `bloc lint`) run outside the sandbox, so a dependency that brings an analyzer plugin or build step would run unreviewed code with the service user's rights. Packages inside the workspace are already in the repository and already loaded by those checks.

TradeHub is a pub workspace. Members declare `resolution: workspace` and refer to each other as `name: <version>` (for example `core_ui: 0.0.1`). Workspace members do not appear in `pubspec.lock`.

## Goals / Non-Goals

**Goals:** let the agent add a dependency on another workspace member; keep every other dependency change blocked; decide before any unsandboxed code runs.

**Non-Goals:** external packages, version changes, removing dependencies, new packages, changes to the root `pubspec.yaml`.

## Decisions

### The check compares lines, not parsed YAML

The service compares the file at the last commit with the file in the worktree. The change is accepted only if:

- no line was removed or altered, and
- every added line that is not blank or a comment is `  <name>: <value>` (two spaces, a plain scalar) directly under the top-level `dependencies:` or `dev_dependencies:` key, and
- `<name>` is the `name` of a workspace member, taken from the root `pubspec.yaml` and the members' `pubspec.yaml` files **at the last commit**, and is not the package itself or already listed in that section, and
- `<value>` is that member's `version` at the last commit, or `any`.

A line comparison rejects anything it does not understand (maps such as `path:`/`git:`/`hosted:`, flow style, anchors), which is the safe direction, and needs no YAML library. The alternative, parsing both files and comparing the trees, would accept more spellings but would add a dependency and more ways to be wrong.

The root `pubspec.yaml`, a new `pubspec.yaml`, and `pubspec.lock` stay protected without exception.

### The workspace member list comes from the last commit

Reading members from the worktree would let the agent declare a new member and then depend on it. The last commit is the reviewed state.

### The agent gets `flutter pub get --offline` and nothing else

After editing `pubspec.yaml` the package configuration must be regenerated, or the analyzer and tests cannot see the dependency. The exact command `flutter pub get --offline` is added to the default allowlist; other `flutter pub` and `dart pub` commands stay refused. The sandbox has no network, so nothing can be downloaded either way. A package that happens to be in the local pub cache could be resolved by the agent during its run, but that stays inside the sandbox and delivery rejects the change.

### The service resolves again before its checks

When an accepted `pubspec.yaml` change is present, the service runs `flutter pub get --offline` itself before each run of the checks, rather than rely on what the agent left. Files this changes are added to the preparation record, so they are not taken for the agent's work. If it fails, the failure is given to the agent like a failing check.

## Risks / Trade-offs

- A workspace member that is itself dangerous to load → it is already in the repository and already loaded by the checks of the packages that depend on it.
- Strict line format rejects a legitimate spelling → the ticket fails with the reason; the format can be widened later.
- Existing installations that set `COMMAND_ALLOWLIST` do not get the new command → documented; without it the agent can still add the dependency but cannot verify it, and the service's checks still run on resolved dependencies.
