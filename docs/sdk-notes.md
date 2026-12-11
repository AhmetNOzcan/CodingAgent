# Agent SDK notes

What this service relies on in `@anthropic-ai/claude-agent-sdk`, checked against
the type definitions of the installed version (0.3.341, `sdk.d.ts`) and the
documentation at https://code.claude.com/docs/en/agent-sdk/.

Status column: **types** = present in the installed type definitions;
**docs** = stated in the documentation; **run** = observed in a probe run
(`scripts/probes/`). Nothing is marked **run** until a probe has been executed.

## Options used

| Purpose | Option / API | Notes | Status |
|---|---|---|---|
| Working directory | `cwd` | The ticket's worktree. | types |
| Trusted config root | `projectConfigRoot` | Absolute path of the checkout `cwd` is a worktree of. Project settings, hooks, and the `.claude` trees are read from there, not from the branch in `cwd`. Not in the original design; see "Findings" below. | types |
| Resume | `resume: <sessionId>` | Mutually exclusive with `continue`. | types, docs |
| Session id | `session_id` on the `system`/`init` message and on every result | Store it when the init message arrives. | docs |
| Session files | `~/.claude/projects/<encoded-cwd>/<id>.jsonl`, or under `CLAUDE_CONFIG_DIR` | | docs |
| Retention | `settings: { cleanupPeriodDays: n }` | Default 30, minimum 1. The `settings` option takes an object and is the highest-priority user-controlled layer. | types |
| External session store | `sessionStore` (alpha) | Mirrors transcript entries to an adapter and loads from it on resume. Not used; see "Findings". | types |
| Budget | `maxBudgetUsd` | Ends with a result of subtype `error_max_budget_usd`. Client-side estimate; can overshoot by one response. | types, docs |
| Turn limit | `maxTurns` | Result subtype `error_max_turns`. | types |
| Structured result | `outputFormat: { type: "json_schema", schema }` | Result carries `structured_output`; failure subtype `error_max_structured_output_retries`. | types, docs |
| Settings sources | `settingSources: ["project"]` | Must include `project` for `CLAUDE.md` to load. `[]` disables filesystem settings. Omitted means user, project, and local. | types |
| Sandbox | `sandbox: { enabled, failIfUnavailable, allowUnsandboxedCommands, network: { allowedDomains, deniedDomains, strictAllowlist, allowLocalBinding }, filesystem: { allowWrite, denyWrite, denyRead, allowRead }, excludedCommands }` | macOS Seatbelt, Linux bubblewrap. | types, docs |
| Environment | `env` | Replaces the subprocess environment; pass an explicit object. | docs |
| Tool set | `tools`, `disallowedTools` | `disallowedTools` removes a tool from the model's context. `allowedTools` only auto-approves; it does not restrict. | types |
| Permission mode | `permissionMode: "dontAsk"` | Values: `default`, `acceptEdits`, `bypassPermissions`, `plan`, `dontAsk`, `auto`. | types |
| Permission callback | `canUseTool(toolName, input, opts) => Promise<PermissionResult>` | Returns `{ behavior: "allow", updatedInput? }` or `{ behavior: "deny", message }`. Not called for calls an allow rule approves. | types, docs |
| Hooks | `hooks: { PreToolUse: [{ hooks: [callback] }] }` | Callback returns `hookSpecificOutput` with a permission decision. | types |
| Custom tool | `tool(name, description, zodShape, handler)` and `createSdkMcpServer({ name, tools })`, passed in `mcpServers` | Model sees `mcp__<server>__<tool>`. | types, docs |
| Stop a run | `query.interrupt()` | Ends the current response with a result of subtype `error_during_execution`. Needs streaming input mode. | types, docs |
| Hard stop | `abortController` | "When aborted, the query will stop and clean up resources." | types |
| Cost | `total_cost_usd` and `modelUsage` on the result | "Cumulative estimated cost in USD for this `query()` call", including stopped calls. `usage` on the result covers the main loop only; prefer `modelUsage`. | types |

## The four points the documentation left open

Probed on 2026-12-10 with `scripts/probes/sdk-probes.ts` (SDK 0.3.341, macOS).

| Question | Result | Consequence |
|---|---|---|
| Which environment variables does the subprocess need? | `PATH`, `ANTHROPIC_API_KEY`, and `CLAUDE_CONFIG_DIR` are sufficient; `HOME` is not needed. Session files appear under `CLAUDE_CONFIG_DIR/projects/`. | The runner passes exactly these, plus what Flutter needs. |
| Does a resumed run's result include earlier runs? | **Yes, cumulative.** First run 896 output tokens; the resumed run, whose answer was one word, reported 902. `total_cost_usd` behaved the same way. This contradicts a plain reading of the type documentation. | Cost per run is accumulated from messages; the result figure is used as a difference from the session's previous total. |
| Does aborting kill child processes of the shell tool? | **Yes.** A `python3 -c "time.sleep(...)"` child was running before `abortController.abort()` and gone three seconds after. The query threw `Claude Code process aborted by user` and produced **no result message**. | No process-group kill is needed. An aborted run has no result, so only the per-message cost exists for it. |
| Can session retention be raised from the SDK? | **Unobserved.** `settings: { cleanupPeriodDays }` is accepted, but a session file aged to 90 days was not deleted in either the control or the long-retention run, so the sweep never ran in these short SDK runs. | The setting is passed anyway. The guarantee rests on the seeded-session fallback, not on retention. |

Also seen: the shell tool refuses a bare `sleep` command, and the model reports
that instead of running it.

## Findings that touch the design

These came from reading the installed types. The first is now in `design.md`
(decision 5); the other two are recorded for later.

1. **`projectConfigRoot`.** With the main clone as the config root, the
   repository's `CLAUDE.md`-adjacent configuration (`.claude/settings.json`,
   hooks, skills, agents) is read from the trusted checkout on `main` instead of
   from the ticket branch. That is a stronger guarantee than protecting
   `.claude/**` after the fact, and it costs one option. Recommended.
2. **`sessionStore` (alpha).** Sessions could be mirrored into Postgres and
   loaded from there on resume, which would make waiting tickets survive a
   machine move and make local retention irrelevant. It is marked alpha, so the
   design keeps local session files plus the seeded fallback. Worth revisiting
   for the server deployment.
3. **`allowedTools` does not restrict.** The design's "only file tools, the
   shell tool, and `ask_human` are enabled" must be implemented with `tools`
   (or `disallowedTools`), not `allowedTools`.

## Found while building the runner

Observed in `test/integration/agent.int.test.ts` (real runs, SDK 0.3.341).

- **The structured result arrives through a tool.** With `outputFormat`, the
  model ends by calling a tool named `StructuredOutput`, and that call passes
  through the `PreToolUse` hook like any other. A deny-by-default hook must
  allow it, or every run ends without a result. The runner treats it as one of
  the service's own tools.
- **A third outcome value.** The schema accepts `asked_question` besides
  `finished` and `not_doable`, so a run that called `ask_human` has an honest
  value to end with. The recorded question still decides: `asked_question`
  without a recorded question is a failed run.
- **`interrupt()` needs a streamed prompt.** The prompt is passed as an async
  iterable that stays open until the run is over.
- **Resumed cost is cumulative, confirmed.** A ticket's cost after a question
  and a resumed run equals the sum of the two runs only when the second
  result is taken as a difference from the first.
- **Session files** are at `<CLAUDE_CONFIG_DIR>/projects/<encoded cwd>/<session id>.jsonl`.
  The runner checks for the file before resuming and starts a seeded session
  when it is gone.
- **Cost while a run is in progress** is estimated from each response's token
  usage and a small price table (`src/agent/pricing.ts`). The SDK's figure
  replaces the estimate when the run ends; only a run that had to be aborted
  keeps the estimate, because an aborted run has no result message.

## Probes

`scripts/probes/sdk-probes.ts` holds one probe per open point. Run one with
`node --env-file=.env scripts/probes/sdk-probes.ts <probe>`; each makes a small
number of model calls.
