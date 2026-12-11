# Walking skeleton findings

Results of tasks group 2, run on 2026-12-10 on macOS with Flutter 3.44.2 and
Agent SDK 0.3.341. Scripts are in `scripts/skeleton/` and `scripts/probes/`.

Status: all of group 2 is done.

The clone used here was made from a local checkout of the repository at `main`
(`a52f136c0`). For task 2.5 the branch was pushed to Azure DevOps by URL.

## Jira Cloud (task 2.1)

| Check | Result |
|---|---|
| `GET /rest/api/2/myself` | 200, returns `accountId`. |
| `POST /rest/api/3/search/jql` | 200. Paging by `nextPageToken` works (second page fetched). |
| `GET /rest/api/2/issue/{key}` | 200. Labels are a string array, assignee carries `accountId`. An empty description is `null`, not an empty string. |
| `GET /rest/api/2/issue/{key}/comment` | 200. The test ticket has no comments, so the plain-text comment body is not yet observed. |
| `POST .../comment` with a plain-text `body` | 201; the author is the token's account. |
| `PUT /rest/api/2/issue/{key}` with `update.labels` add, then remove | 204 each; other labels, status, and assignee unchanged. |

The credentials belong to a developer, who is also the test ticket's assignee;
no separate Jira seat is available for a bot. Decision: the service recognises
its own comments by recorded comment id instead of by author (design,
decision 3).

## Workspace and gate (task 2.2)

| Step | Result | Time |
|---|---|---|
| `flutter pub get` at the workspace root | ok | 8 s |
| `dart analyze` | no issues | 24 s |
| `flutter analyze` | no issues | 19 s |
| `bloc lint apps packages` | ok | 23 s |
| `tool/verify_tokens.sh`, `verify_strings.sh`, `verify_conventions.sh` | ok | about 1 s each |

The whole gate takes about 70 seconds on untouched `main`.

**`flutter pub get` changes tracked files on an untouched worktree:**
`pubspec.lock` (five test packages move to the versions this Flutter SDK pins)
and two iOS `xcconfig` files (a CocoaPods include line is added). With
`git add -A` these would be committed in every pull request, and every pull
request would carry a false dependency notice.

`bloc lint` prints an interactive "Would you like to update? (y/N)" prompt. It
exits 0 when standard input is closed, so gate commands must be run that way.

## Sandboxed agent run (task 2.3)

Final working configuration:

- writable directories: the worktree (implicit), the pub cache
  (`~/.pub-cache`), and the Flutter SDK's `bin/cache`;
- `network.allowLocalBinding: true`;
- environment: `PATH` (Flutter bin, pub cache bin, system), `HOME`,
  `PUB_CACHE`, `ANTHROPIC_API_KEY`, `CLAUDE_CONFIG_DIR`.

| Command | Result |
|---|---|
| `cd <pkg> && dart test` (pure Dart package) | 104 tests passed. |
| `cd <pkg> && dart run build_runner build` | Built; outputs identical to the committed files. |
| `cd <pkg> && flutter test --no-pub` | 63 tests passed. |
| `cd <pkg> && flutter test` (without `--no-pub`) | **Fails**: the implicit dependency fetch cannot reach the registry (see below). |
| `git status` | ok. |

What had to change to get there:

1. Without the Flutter SDK's `bin/cache` writable, every `dart` and `flutter`
   command fails at startup (`engine.stamp`: operation not permitted).
2. Without `allowLocalBinding`, `flutter test` cannot open its loopback socket.
3. The shell tool keeps its working directory between calls. A relative
   `cd packages/...` in a second command fails because the shell is still in
   the first package. The policy must resolve `cd` targets against the
   directory the hook reports, not against the worktree root.

**The package registry is not reachable from Dart inside the sandbox, even
though `pub.dev` is on the allowed host list.** A plain HTTPS request to
`pub.dev` from Dart fails with a TLS handshake error
(`CERTIFICATE_VERIFY_FAILED`), and so does `flutter pub get`. The cause was not
investigated further. As it stands the agent cannot fetch dependencies.

## Boundaries (task 2.4)

A Dart test planted in the worktree tried each action from inside the sandbox.

| Attempt | Result |
|---|---|
| Write a file inside the worktree | written |
| Write a file in the home directory | blocked |
| Write into the main clone's `.git/hooks` | blocked |
| Read the service's `.env` | blocked |
| HTTPS request to `example.com` (not on the host list) | blocked |
| Jira or Azure DevOps variables in the environment | none |
| Model API key in the environment | present, as the design expects |
| `python3 -c 'print(1)'` with an allow rule for it in the settings | refused by the `PreToolUse` hook |
| `git push` | refused by the hook |

Further observations:

- **The hook takes precedence over allow rules.** With `Bash(python3 *)`
  allowed in the loaded settings, the hook's denial still stood.
- **`projectConfigRoot` works.** With it set to the main clone, a
  `.claude/settings.json` in the worktree had no effect (its environment marker
  was absent). In a control run without it, the marker was present.
- **`CLAUDE.md` is read from the worktree**, not from the config root, even
  with `projectConfigRoot` set. An agent that edits `CLAUDE.md` would see its
  own edit in a resumed session. The protected path check still fails such a
  ticket at delivery.
- **The repository tracks no `.claude/settings.json`.** The allow rules found
  during exploration are in a developer's local, untracked file. A clean clone
  has none, so the bypass described in the design does not exist today; the
  hook remains as the guard against one being added.
- **The sandbox asks for network access through `canUseTool`** with the tool
  name `SandboxNetworkAccess` when a host is not on the list. The callback must
  deny it; the skeleton's did.
- Only the `.env` file was read-denied, not the whole service directory,
  because in this setup the worktrees live under the service directory.
- **`maxBudgetUsd` on a resumed run:** a resumed run given a budget below what
  the session had already cost completed normally, which suggests the budget
  counts the run and not the session. The run was a single response, and the
  budget can overshoot by one response, so this is not conclusive.

## Push and pull request on Azure DevOps Server (task 2.5)

| Check | Result |
|---|---|
| Sign-in, repository, `main`, pull request list with `api-version=7.0` | ok. `connectionData` exists only as `7.0-preview`. |
| Commit with `core.hooksPath=/dev/null` and a bot identity | ok; planted `pre-commit` and `pre-push` hooks did not run. |
| Commit contains only the intended file | ok; the three files changed by preparation were left unstaged. |
| Push with the token in `GIT_CONFIG_*` environment variables | ok. |
| Credential left in git configuration | none. |
| `POST .../pullrequests` (non-draft, to `main`) | 201. |
| Build validation | Started: the policy evaluations showed "Unit Test" running and "PR Teams Notification" completed. |
| Abandon the pull request, delete the remote branch | ok; the branch is gone on the server. |

Notes:

- The token has no Build scope (`_apis/build/builds` returns 401). The service
  does not need it; policy state is readable through
  `_apis/policy/evaluations` (`7.0-preview`) with the Code scope.
- The token is passed in environment variables rather than `git -c ...`, so it
  does not appear in the process list.
- The server accepted a commit whose author email is not a real account.
- The pull request is authored by the token's owner, a developer.

## Where the design is contradicted

Decisions taken on 2026-12-10 are noted under each point; the design, specs,
and tasks have been updated to match.

1. **Preparation dirties tracked files.** Delivery cannot use a bare
   `git add -A`. Proposed: record the files `flutter pub get` changed and their
   content after preparation, and leave out of the commit any of them whose
   content is unchanged since then. **Decided: as proposed.**
2. **The agent cannot fetch dependencies.** The spec scenario "Fetching a
   dependency" does not hold. Either the orchestrator fetches dependencies
   outside the sandbox on the agent's request, or tickets that change
   dependencies are declared out of scope for the prototype. In both cases the
   agent's `flutter test` must be `flutter test --no-pub`. **Decided: dependency
   changes are out of scope for the prototype.**
3. **The agent can write to the Flutter SDK the gate runs.** The SDK's
   `bin/cache` must be writable inside the sandbox, and the orchestrator runs
   the gate with a Flutter SDK outside the sandbox. If both use the same SDK
   directory, agent-run code could alter tools the orchestrator later executes.
   Proposed: two SDK directories, one for the agent and one for the
   orchestrator. **Decided: keep one SDK and accept the risk for the local
   prototype.**
4. **`CLAUDE.md` comes from the worktree.** Proposed: the policy hook refuses
   file-tool writes to protected paths outright, so the agent learns
   immediately instead of failing at delivery. **Decided: as proposed.**
5. **Shell working directory persists** (implementation detail of decision 5;
   the wording "optionally preceded by `cd`" stays true).
6. **The design's statement about the repository's allow rules is wrong** and
   should be corrected; the mechanism it motivates is kept.
