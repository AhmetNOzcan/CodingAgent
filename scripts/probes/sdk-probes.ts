// Throwaway probes for the four points the SDK documentation leaves open
// (tasks 1.4, see docs/sdk-notes.md). Each makes a few small model calls.
//
//   ANTHROPIC_API_KEY=... node scripts/probes/sdk-probes.ts <probe>
//
// Probes: minimal-env | resume-cost | resume-budget | retention | abort-children | all
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("ANTHROPIC_API_KEY is not set.");
  process.exit(2);
}
const MODEL = process.env.PROBE_MODEL ?? "claude-haiku-5-5";

function scratch(label: string): { cwd: string; configDir: string } {
  const root = mkdtempSync(join(tmpdir(), `sdk-probe-${label}-`));
  const cwd = join(root, "work");
  const configDir = join(root, "claude-config");
  mkdirSync(cwd);
  mkdirSync(configDir);
  return { cwd, configDir };
}

/** The smallest environment we expect the subprocess to need. */
function minimalEnv(configDir: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    ANTHROPIC_API_KEY: apiKey as string,
    CLAUDE_CONFIG_DIR: configDir,
  };
}

interface RunResult {
  sessionId: string | undefined;
  subtype: string | undefined;
  cost: number | undefined;
  text: string;
  messages: number;
  outputTokens: number | undefined;
  resultAt: number | undefined;
}

async function run(prompt: string, options: Options, onMessage?: (m: SDKMessage) => void): Promise<RunResult> {
  const out: RunResult = {
    sessionId: undefined,
    subtype: undefined,
    cost: undefined,
    text: "",
    messages: 0,
    outputTokens: undefined,
    resultAt: undefined,
  };
  try {
    for await (const m of query({ prompt, options: { model: MODEL, ...options } })) {
      out.messages++;
      onMessage?.(m);
      if (m.type === "system" && m.subtype === "init") out.sessionId = m.session_id;
      if (m.type === "result") {
        out.subtype = m.subtype;
        out.cost = m.total_cost_usd;
        out.resultAt = Date.now();
        out.outputTokens = Object.values(m.modelUsage).reduce((sum, u) => sum + u.outputTokens, 0);
        if (m.subtype === "success") out.text = m.result;
      }
    }
  } catch (err) {
    out.text = `THREW: ${err instanceof Error ? err.message : String(err)}`;
  }
  return out;
}

async function probeMinimalEnv(): Promise<void> {
  const { cwd, configDir } = scratch("env");
  const r = await run("Reply with the single word OK.", {
    cwd,
    env: minimalEnv(configDir),
    settingSources: [],
    tools: [],
  });
  console.log("minimal-env:", JSON.stringify(r));
  console.log("  env passed: PATH, ANTHROPIC_API_KEY, CLAUDE_CONFIG_DIR (no HOME)");
  console.log("  session files under config dir:", existsSync(join(configDir, "projects")) ? readdirSync(join(configDir, "projects")) : "none");
  console.log(r.subtype === "success" ? "  => the three variables are sufficient" : "  => NOT sufficient; rerun adding HOME");
}

async function probeResumeCost(): Promise<void> {
  const { cwd, configDir } = scratch("resume");
  const base: Options = { cwd, env: minimalEnv(configDir), settingSources: [], tools: [] };
  // A long first answer and a one-word second answer: output tokens are not
  // re-billed on resume, so they tell per-call from cumulative reporting.
  const first = await run(
    "Remember the word kumquat. Then write the integers from 1 to 400 separated by spaces, and nothing else.",
    base,
  );
  console.log("resume-cost first :", JSON.stringify(first));
  if (!first.sessionId) return console.log("  => no session id; cannot continue");
  const second = await run("Which word did I ask you to remember? Reply with that word only.", {
    ...base,
    resume: first.sessionId,
  });
  console.log("resume-cost second:", JSON.stringify(second));
  console.log("  recalled:", /kumquat/i.test(second.text));
  console.log("  same session id on resume:", second.sessionId === first.sessionId);
  const cumulative = (second.outputTokens ?? 0) >= (first.outputTokens ?? 0);
  console.log(`  output tokens: first=${first.outputTokens} second=${second.outputTokens}`);
  console.log(cumulative ? "  => figures are CUMULATIVE across the session" : "  => figures are per query() call");
}

async function probeResumeBudget(): Promise<void> {
  // Does maxBudgetUsd on a resumed run count the whole session or only the run?
  // The first run is made expensive (long output); the resumed run is cheap and
  // gets a budget below what the session has already cost.
  const { cwd, configDir } = scratch("budget");
  const base: Options = { cwd, env: minimalEnv(configDir), settingSources: [], tools: [] };
  const first = await run("Write the integers from 1 to 600 separated by spaces, and nothing else.", base);
  if (!first.sessionId || !first.cost) return console.log("resume-budget: first run failed", JSON.stringify(first));
  const budget = first.cost * 0.6;
  const second = await run("Reply with the single word OK.", { ...base, resume: first.sessionId, maxBudgetUsd: budget });
  console.log(`resume-budget: first cost ${first.cost}, resumed with maxBudgetUsd ${budget}`);
  console.log(`  resumed run: subtype=${second.subtype} reported cost=${second.cost} text=${JSON.stringify(second.text.slice(0, 40))}`);
  console.log(
    second.subtype === "error_max_budget_usd"
      ? "  => the budget counts the WHOLE SESSION (already over on resume)"
      : "  => the budget counts only the resumed run",
  );
}

async function probeRetention(): Promise<void> {
  // Create a real session, age its file to 90 days, then run again with the
  // default retention (control) and with a long one, and see which survives.
  for (const [label, days] of [["control(default 30)", undefined], ["cleanupPeriodDays=3650", 3650]] as const) {
    const { cwd, configDir } = scratch("retention");
    const base: Options = { cwd, env: minimalEnv(configDir), settingSources: ["project"], tools: [] };
    const seed = await run("Reply with the single word OK.", base);
    const projectsDir = join(configDir, "projects");
    const projectDir = join(projectsDir, readdirSync(projectsDir)[0] ?? "");
    const sessionFile = join(projectDir, `${seed.sessionId}.jsonl`);
    if (!existsSync(sessionFile)) {
      console.log(`retention ${label}: no session file at ${sessionFile}; inconclusive`);
      continue;
    }
    const old = new Date(Date.now() - 90 * 24 * 3600 * 1000);
    utimesSync(sessionFile, old, old);
    utimesSync(projectDir, old, old);
    // A second, unrelated run gives the sweep a chance to happen.
    const other = scratch("retention-other");
    const r = await run("Write the integers from 1 to 200 separated by spaces.", {
      ...base,
      cwd: other.cwd,
      ...(days === undefined ? {} : { settings: { cleanupPeriodDays: days } }),
    });
    await new Promise((res) => setTimeout(res, 8000));
    console.log(`retention ${label}: run=${r.subtype} aged session survives=${existsSync(sessionFile)}`);
  }
  console.log("  => expected: control deletes the aged session, the long setting keeps it.");
  console.log("     If the control also keeps it, the sweep did not run in this mode and the probe is inconclusive.");
}

function pgrep(pattern: string): string {
  try {
    return execFileSync("pgrep", ["-fl", pattern], { encoding: "utf8" });
  } catch {
    // pgrep exits non-zero when nothing matches.
    return "";
  }
}

async function probeAbortChildren(): Promise<void> {
  const { cwd, configDir } = scratch("abort");
  const marker = "31337";
  const child = `python3 -c "import time; time.sleep(${marker})"`;
  const controller = new AbortController();
  let sawBash = false;
  let aliveBeforeAbort = "";
  let abortedAt: number | undefined;
  const pending = run(
    // The shell tool refuses a bare `sleep`, so use another long-running child.
    `Use the Bash tool to run exactly this command in the foreground and wait for it: ${child}`,
    {
      cwd,
      env: minimalEnv(configDir),
      settingSources: [],
      tools: ["Bash"],
      permissionMode: "dontAsk",
      allowedTools: ["Bash"],
      abortController: controller,
    },
    (m) => {
      if (m.type === "assistant" && !sawBash && JSON.stringify(m.message.content).includes(`time.sleep(${marker})`)) {
        sawBash = true;
        setTimeout(() => {
          aliveBeforeAbort = pgrep(`time.sleep.${marker}`);
          abortedAt = Date.now();
          controller.abort();
        }, 6000);
      }
    },
  );
  const r = await pending;
  await new Promise((res) => setTimeout(res, 3000));
  const survivors = pgrep(`time.sleep.${marker}`);
  console.log("abort-children:", JSON.stringify({ sawBash, ...r }));
  console.log("  child running just before abort:", aliveBeforeAbort.trim() || "NO (probe inconclusive)");
  console.log(
    "  result message:",
    r.resultAt === undefined ? "none" : r.resultAt < (abortedAt ?? Infinity) ? "arrived BEFORE the abort" : "arrived after the abort",
  );
  console.log("  surviving child processes:", survivors.trim() || "none");
  console.log(survivors.trim() ? "  => abort does NOT kill children; the runner must kill the process group" : "  => children were killed");
  if (survivors.trim()) {
    try {
      execFileSync("pkill", ["-f", `time.sleep.${marker}`]);
    } catch {
      /* already gone */
    }
  }
}

const probes: Record<string, () => Promise<void>> = {
  "minimal-env": probeMinimalEnv,
  "resume-cost": probeResumeCost,
  "resume-budget": probeResumeBudget,
  retention: probeRetention,
  "abort-children": probeAbortChildren,
};

const which = process.argv[2] ?? "";
const selected = which === "all" ? Object.keys(probes) : [which];
if (selected.some((name) => !(name in probes))) {
  console.error(`usage: node scripts/probes/sdk-probes.ts <${Object.keys(probes).join(" | ")} | all>`);
  process.exit(2);
}
for (const name of selected) {
  console.log(`\n=== ${name} (model ${MODEL}) ===`);
  await probes[name]!();
}
