// Runs the agent once in a scratch directory and prints how the run ended.
//   node --env-file=.env scripts/debug/run-once.mjs (after npm run build) "<prompt>"
/* global process, console */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRunner } from "../../dist/agent/runner.js";
import { loadConfig } from "../../dist/config.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "run-once-")));
execFileSync("git", ["init", "--quiet", root]);
const config = loadConfig({
  ...process.env,
  DATABASE_URL: "postgres://x/y",
  REPO_PATH: root,
  WORKTREE_DIR: join(root, "wt"),
  SESSION_DIR: join(root, "sessions"),
  BOT_NAME: "x",
  BOT_EMAIL: "x@example.invalid",
  AGENT_MODEL: process.env.AGENT_TEST_MODEL ?? "claude-haiku-5-5",
  COMMAND_ALLOWLIST: "git status,env",
});
const runner = new AgentRunner({ config, serviceSecrets: [] });
const result = await runner.run({ worktree: root, prompt: process.argv[2] ?? "Finish with outcome finished and summary ok.", budgetUsd: 1, budgetKind: "ticket", timeoutMs: 120_000 });
console.log("END", JSON.stringify(result.end), "cost", result.costUsd);
for (const m of result.transcript) {
  if (m.type === "result") {
    const { subtype, is_error, num_turns, structured_output, result: text, errors, terminal_reason } = m;
    console.log("RESULT", JSON.stringify({ subtype, is_error, num_turns, structured_output, text, errors, terminal_reason }));
  } else if (m.type === "assistant") {
    const content = (m.message).content;
    for (const b of content) console.log("ASSISTANT", b.type, JSON.stringify(b.type === "text" ? b.text : b.type === "tool_use" ? { name: b.name, input: b.input } : "").slice(0, 300));
  } else if (m.type === "system") console.log("SYSTEM", m.subtype, m.subtype === "init" ? JSON.stringify({ tools: m.tools, mcp: m.mcp_servers }) : "");
}
