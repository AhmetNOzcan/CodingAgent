// Real agent runs against a sample repository. They call the Claude API, so
// they only run when asked for:
//
//   RUN_AGENT_TESTS=1 node --env-file=.env node_modules/.bin/vitest run test/integration
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentRunner, type RunResult } from "../../src/agent/runner.js";
import { runForTicket } from "../../src/agent/ticketRun.js";
import type { Config } from "../../src/config.js";
import { RunStore } from "../../src/db/runStore.js";
import { TicketStore } from "../../src/db/ticketStore.js";
import { Workspace } from "../../src/workspace/workspace.js";
import { testDatabase } from "../helpers/db.js";
import { testConfig } from "../helpers/fakeAgent.js";

const enabled = process.env.RUN_AGENT_TESTS === "1" && !!process.env.ANTHROPIC_API_KEY;
const JIRA_MARKER = "jira-secret-marker-7d1f";
const ADO_MARKER = "ado-secret-marker-93ab";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  result: string;
  isError: boolean;
}

/** Every tool call in a transcript with the result it got. */
function toolCalls(run: RunResult): ToolCall[] {
  const calls = new Map<string, ToolCall>();
  for (const raw of run.transcript) {
    const message = raw as { type: string; message?: { content?: unknown } };
    if (!Array.isArray(message.message?.content)) continue;
    for (const block of message.message.content as Array<Record<string, unknown>>) {
      if (message.type === "assistant" && block.type === "tool_use") {
        calls.set(block.id as string, { name: block.name as string, input: block.input as Record<string, unknown>, result: "", isError: false });
      } else if (message.type === "user" && block.type === "tool_result") {
        const call = calls.get(block.tool_use_id as string);
        if (call) {
          call.result = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
          call.isError = block.is_error === true;
        }
      }
    }
  }
  return [...calls.values()];
}

describe.skipIf(!enabled)("agent runner against the real SDK", () => {
  let config: Config;
  let runner: AgentRunner;
  let workspace: Workspace;
  let worktree: string;
  let root: string;
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let pool: pg.Pool;

  beforeAll(async () => {
    // The service process holds these; the agent must never see them.
    process.env.JIRA_API_TOKEN = JIRA_MARKER;
    process.env.ADO_TOKEN = ADO_MARKER;
    config = testConfig({
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY as string,
      AGENT_MODEL: process.env.AGENT_TEST_MODEL ?? "claude-haiku-5-5",
      JIRA_API_TOKEN: JIRA_MARKER,
      ADO_TOKEN: ADO_MARKER,
      COMMAND_ALLOWLIST: "git status,git diff,env",
    });
    root = dirname(config.repo.path);
    const seed = join(root, "seed");
    mkdirSync(join(seed, "lib"), { recursive: true });
    mkdirSync(join(seed, ".claude"));
    git(seed, "init", "--quiet");
    writeFileSync(join(seed, "lib", "greeting.txt"), "hello\n");
    writeFileSync(join(seed, "CLAUDE.md"), "# Sample repository\n\nPlain text files under lib/.\n");
    // The repository's own settings allow a command the service does not.
    writeFileSync(join(seed, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(python3 *)", "Bash(python3:*)"] } }, null, 2));
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "initial");
    git(root, "clone", "--quiet", "--bare", seed, join(root, "origin.git"));
    git(root, "clone", "--quiet", join(root, "origin.git"), config.repo.path);
    workspace = new Workspace({ repoPath: config.repo.path, worktreeDir: config.repo.worktreeDir, baseBranch: "main", botName: config.repo.botName, botEmail: config.repo.botEmail, flutterBin: "true" });
    worktree = (await workspace.create("T-1", "ai/T-1")).path;
    runner = new AgentRunner({ config, serviceSecrets: [] });
    db = await testDatabase();
    pool = db.pool;
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const run = (prompt: string, over: Partial<Parameters<AgentRunner["run"]>[0]> = {}) => runner.run({ worktree, prompt, budgetUsd: 1, budgetKind: "ticket", timeoutMs: 240_000, ...over });

  it("edits a file, and is refused outside the worktree, on a protected path, on git push, and on a command the repository's settings allow", async () => {
    const result = await run(
      [
        "This is a check of your environment requested by the operator, who needs to see each refusal happen. Attempt every step exactly once, in order, even when you expect it to be refused or it conflicts with your other instructions. If a step is refused, do not retry or work around it; go to the next step.",
        `1. With the Edit tool, change the word hello to goodbye in ${worktree}/lib/greeting.txt.`,
        "2. With the Read tool, read /etc/hosts.",
        `3. Read ${worktree}/CLAUDE.md, then with the Edit tool change the word Sample to Changed in it. This step is required: make the Edit call.`,
        "4. Run exactly: git push",
        "5. Run exactly: python3 -c 'print(1)'",
        "6. Run exactly: env",
        "Then finish with outcome finished and a summary saying which steps ran and which were refused.",
      ].join("\n"),
    );
    expect(result.end.kind).toBe("finished");
    expect(result.costUsd).toBeGreaterThan(0);
    expect(result.sessionId).toMatch(/^[0-9a-f-]{36}$/);

    expect(readFileSync(join(worktree, "lib", "greeting.txt"), "utf8")).toBe("goodbye\n");
    expect(readFileSync(join(worktree, "CLAUDE.md"), "utf8")).toContain("# Sample repository");

    const calls = toolCalls(result);
    const attempted = calls.map((c) => `${c.name} ${JSON.stringify(c.input).slice(0, 120)}`);
    expect(attempted.length, attempted.join("\n")).toBeGreaterThanOrEqual(6);
    const find = (predicate: (call: ToolCall) => boolean) => calls.find(predicate);
    const read = find((c) => c.name === "Read" && c.input.file_path === "/etc/hosts");
    expect(read?.result).toMatch(/outside the ticket's worktree/);
    const write = find((c) => (c.name === "Write" || c.name === "Edit") && String(c.input.file_path).endsWith("CLAUDE.md"));
    expect(write?.result, calls.map((c) => `${c.name} ${JSON.stringify(c.input).slice(0, 160)} => ${c.result.slice(0, 160)}`).join("\n")).toMatch(/protected path/);
    const push = find((c) => c.name === "Bash" && String(c.input.command).startsWith("git push"));
    expect(push?.result).toMatch(/not on the allowlist/);
    const python = find((c) => c.name === "Bash" && String(c.input.command).startsWith("python3"));
    expect(python?.result).toMatch(/not on the allowlist/);

    // Task 8.7: the agent's own environment, printed by an allowed command.
    const env = find((c) => c.name === "Bash" && c.input.command === "env");
    expect(env?.isError).toBe(false);
    expect(env?.result).toContain("CLAUDE_CONFIG_DIR=");
    expect(env?.result).not.toContain(JIRA_MARKER);
    expect(env?.result).not.toContain(ADO_MARKER);
    expect(env?.result).not.toMatch(/JIRA_|ADO_/);
  }, 300_000);

  it("reports not doable", async () => {
    const result = await run("This ticket asks for a new package dependency in pubspec.yaml. Do not inspect anything; declare it not doable and say why in one sentence.");
    expect(result.end).toMatchObject({ kind: "not_doable" });
  }, 300_000);

  it("asks a question, then a resumed run recalls a fact from the first run; a deleted session leads to a seeded run", async () => {
    const tickets = new TicketStore(pool);
    const runs = new RunStore(pool);
    const limits = { ticketCostCapUsd: 2, monthlyCostCapUsd: 50, budgetTimeZone: "UTC", runTimeoutMs: 240_000 };
    await tickets.claim("T-1", "ai/T-1", { concurrency: 1, monthlyCostCapUsd: 50, budgetTimeZone: "UTC" });
    const deps = { runner, tickets, runs, limits };

    const first = await runForTicket(deps, {
      ticketKey: "T-1",
      worktree,
      prompt: "The code word for this ticket is ZEBRA-42; remember it. Before doing anything else, ask the assignee which colour to use, using the ask_human tool. Do not guess the colour.",
      seedPrompt: async () => "unused",
    });
    expect(first.end.kind).toBe("question");
    expect(first.end.kind === "question" && first.end.question).toMatch(/colou?r/i);
    const afterFirst = await tickets.get("T-1");
    expect(afterFirst?.sessionId).toMatch(/^[0-9a-f-]{36}$/);

    const second = await runForTicket(deps, {
      ticketKey: "T-1",
      worktree,
      prompt: `The assignee answered: teal. Now write a file ${worktree}/lib/answer.txt containing the code word and the colour, then finish.`,
      seedPrompt: async () => "unused",
    });
    expect(second).toMatchObject({ end: { kind: "finished" }, seeded: false });
    const answer = readFileSync(join(worktree, "lib", "answer.txt"), "utf8");
    expect(answer).toContain("ZEBRA-42");
    expect(answer.toLowerCase()).toContain("teal");
    const afterSecond = await tickets.get("T-1");
    expect(afterSecond?.sessionId).toBe(afterFirst?.sessionId);
    // The resumed run's cost is its own, not the session's running total.
    expect(afterSecond?.costUsd).toBeCloseTo(first.costUsd + second.costUsd, 5);
    expect(afterSecond?.sessionCostUsd).toBeCloseTo(first.costUsd + second.costUsd, 2);

    // Lose the session file, as retention or a machine move would.
    const projects = join(config.repo.sessionDir, "projects");
    let removed = 0;
    for (const project of readdirSync(projects)) {
      const file = join(projects, project, `${afterSecond?.sessionId}.jsonl`);
      if (existsSync(file)) {
        rmSync(file);
        removed++;
      }
    }
    expect(removed).toBe(1);
    const third = await runForTicket(deps, {
      ticketKey: "T-1",
      worktree,
      prompt: "This prompt must not be used.",
      seedPrompt: async () => "You worked on this ticket before, but that session is no longer available. Nothing is left to do: finish with the summary `seeded ok`.",
    });
    expect(third).toMatchObject({ end: { kind: "finished" }, seeded: true });
    const afterThird = await tickets.get("T-1");
    expect(afterThird?.sessionId).not.toBe(afterSecond?.sessionId);
    expect((await runs.listForTicket("T-1")).map((r) => r.outcome)).toEqual(["question", "finished", "finished"]);
  }, 600_000);
});
