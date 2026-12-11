import { rmSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { costOfUsage, priceFor } from "../src/agent/pricing.js";
import { AgentRunner, agentEnvironment, sessionExists, type RunRequest } from "../src/agent/runner.js";
import { runBudget, runForTicket } from "../src/agent/ticketRun.js";
import { RunStore } from "../src/db/runStore.js";
import { TicketStore, type Limits } from "../src/db/ticketStore.js";
import { testDatabase } from "./helpers/db.js";
import { assistant, createSessionFile, fakeQuery, init, result, testConfig, type Step } from "./helpers/fakeAgent.js";

const config = testConfig();
const request = (over: Partial<RunRequest> = {}): RunRequest => ({ worktree: "/work/T-1", prompt: "Do the ticket.", budgetUsd: 5, budgetKind: "ticket", timeoutMs: 5_000, ...over });
const runner = (scripts: Step[][], onInterrupt?: Step | null) => {
  const fake = onInterrupt === undefined ? fakeQuery(scripts) : fakeQuery(scripts, onInterrupt);
  return { fake, runner: new AgentRunner({ config, serviceSecrets: ["/srv/agent/.env"], queryFn: fake.queryFn, interruptGraceMs: 30 }) };
};
// Sonnet: $2 in, $10 out per million tokens.
const M = 1_000_000;

describe("pricing", () => {
  it("prices input, output, cache reads, and cache writes", () => {
    expect(costOfUsage({ input_tokens: M, output_tokens: M }, "claude-sonnet-5-5")).toBeCloseTo(12);
    expect(costOfUsage({ cache_read_input_tokens: M }, "claude-sonnet-5-5")).toBeCloseTo(0.1);
    expect(costOfUsage({ cache_creation_input_tokens: M }, "claude-sonnet-5-5")).toBeCloseTo(2.5);
    expect(costOfUsage({ cache_creation_input_tokens: M, cache_creation: { ephemeral_1h_input_tokens: M } }, "claude-sonnet-5-5")).toBeCloseTo(4);
    expect(costOfUsage(null, "claude-sonnet-5-5")).toBe(0);
  });

  it("overestimates a model it does not know", () => {
    expect(priceFor("some-future-model").input).toBeGreaterThanOrEqual(priceFor("claude-fable-5-2").input);
  });
});

describe("run options", () => {
  it("confines the agent: worktree, trusted config root, own session dir, sandbox, policy hook, deny-all callback", async () => {
    const { runner: r } = runner([]);
    const options = r.buildOptions(request(), new AbortController(), () => undefined);
    expect(options.cwd).toBe("/work/T-1");
    expect(options.projectConfigRoot).toBe(config.repo.path);
    expect(options.settingSources).toEqual(["project"]);
    expect(options.tools).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    expect(options.disallowedTools).toEqual(["WebFetch", "WebSearch"]);
    expect(options.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    expect(options.sandbox?.filesystem?.denyRead).toContain("/srv/agent/.env");
    expect(options.outputFormat?.type).toBe("json_schema");
    expect(options.resume).toBeUndefined();
    expect(options.maxBudgetUsd).toBe(5);
    expect(await options.canUseTool?.("SandboxNetworkAccess", { host: "example.com" }, {} as never)).toMatchObject({ behavior: "deny" });

    const hook = options.hooks?.PreToolUse?.[0]?.hooks[0];
    const decide = async (tool_name: string, tool_input: unknown) =>
      ((await hook?.({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: "/work/T-1" } as never, undefined, { signal: new AbortController().signal })) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput
        .permissionDecision;
    expect(await decide("Bash", { command: "dart analyze" })).toBe("allow");
    expect(await decide("Bash", { command: "git push" })).toBe("deny");
    expect(await decide("Read", { file_path: "/etc/passwd" })).toBe("deny");
    expect(await decide("Write", { file_path: "/work/T-1/CLAUDE.md" })).toBe("deny");
    expect(await decide("mcp__service__ask_human", { question: "?" })).toBe("allow");
    // The SDK delivers the structured final result through this tool.
    expect(await decide("StructuredOutput", { outcome: "finished", summary: "x" })).toBe("allow");
    expect(await decide("WebFetch", { url: "https://example.com" })).toBe("deny");
  });

  it("gives the agent an environment without the Jira or Azure DevOps credentials", () => {
    const env = agentEnvironment(config, { HOME: "/home/agent", JIRA_API_TOKEN: "jira-secret", ADO_TOKEN: "ado-secret", SOMETHING_ELSE: "x" });
    expect(Object.keys(env).sort()).toEqual(["ANTHROPIC_API_KEY", "CI", "CLAUDE_CONFIG_DIR", "FLUTTER_SUPPRESS_ANALYTICS", "HOME", "PATH"]);
    expect(env.CLAUDE_CONFIG_DIR).toBe(config.repo.sessionDir);
    expect(JSON.stringify(env)).not.toMatch(/jira-secret|ado-secret/);
    const { runner: r } = runner([]);
    expect(JSON.stringify(r.buildOptions(request(), new AbortController(), () => undefined).env)).not.toMatch(/jira-secret|ado-secret/);
  });

  it("resumes a session and widens the SDK budget by what the session already cost", () => {
    createSessionFile(config, "sess-1");
    const { runner: r } = runner([]);
    const options = r.buildOptions(request({ resumeSessionId: "sess-1", sessionCostBeforeUsd: 2, budgetUsd: 3 }), new AbortController(), () => undefined);
    expect(options.resume).toBe("sess-1");
    expect(options.maxBudgetUsd).toBe(5);
  });
});

describe("run outcomes", () => {
  it("reports finished with its summary and passes the prompt", async () => {
    const { runner: r, fake } = runner([[init("s-1"), assistant("m1", { input_tokens: 1000, output_tokens: 100 }), result({ total_cost_usd: 0.4, structured_output: { outcome: "finished", summary: " Added the field. " } })]]);
    const seen: string[] = [];
    const run = await r.run(request({ onSessionId: (id) => void seen.push(id) }));
    expect(run.end).toEqual({ kind: "finished", summary: "Added the field." });
    expect(run).toMatchObject({ costUsd: 0.4, sessionId: "s-1", sessionCostUsd: 0.4 });
    expect(seen).toEqual(["s-1"]);
    expect(fake.calls[0]?.prompt).toBe("Do the ticket.");
    expect(run.transcript).toHaveLength(3);
  });

  it("reports not doable", async () => {
    const { runner: r } = runner([[init("s-1"), result({ structured_output: { outcome: "not_doable", summary: "Needs a new dependency." } })]]);
    expect((await r.run(request())).end).toEqual({ kind: "not_doable", summary: "Needs a new dependency." });
  });

  it("reports a question, which takes precedence over the structured result", async () => {
    const { runner: r } = runner([[init("s-1"), { ask: "Which currency?" }, result({ structured_output: { outcome: "finished", summary: "Done anyway." } })]]);
    expect((await r.run(request())).end).toEqual({ kind: "question", question: "Which currency?" });
  });

  it.each([
    ["no structured result", result({ structured_output: undefined })],
    ["an unknown outcome", result({ structured_output: { outcome: "maybe", summary: "x" } })],
    ["an empty summary", result({ structured_output: { outcome: "finished", summary: " " } })],
    ["a claimed question that was never recorded", result({ structured_output: { outcome: "asked_question", summary: "x" } })],
    ["an error result", result({ subtype: "error_max_structured_output_retries" })],
  ])("treats %s as a failure", async (_name, last) => {
    const { runner: r } = runner([[init("s-1"), last]]);
    expect((await r.run(request())).end.kind).toBe("error");
  });

  it("treats a run that ends with no result, or throws, as a failure", async () => {
    expect((await runner([[init("s-1")]]).runner.run(request())).end).toMatchObject({ kind: "error", sessionMissing: false });
    expect((await runner([[init("s-1"), { throws: "spawn failed" }]]).runner.run(request())).end).toMatchObject({ kind: "error", message: expect.stringContaining("spawn failed") });
  });
});

describe("sessions", () => {
  it("reports a missing session without calling the SDK", async () => {
    const { runner: r, fake } = runner([]);
    expect(sessionExists(config.repo.sessionDir, "never-existed")).toBe(false);
    const run = await r.run(request({ resumeSessionId: "never-existed" }));
    expect(run.end).toMatchObject({ kind: "error", sessionMissing: true });
    expect(fake.calls).toHaveLength(0);
  });

  it("recognises the SDK refusing a resume", async () => {
    createSessionFile(config, "sess-broken");
    const { runner: r } = runner([[result({ subtype: "error_during_execution", errors: ["No conversation found with session ID: sess-broken"] })]]);
    expect((await r.run(request({ resumeSessionId: "sess-broken" }))).end).toMatchObject({ kind: "error", sessionMissing: true });
  });

  it("subtracts what earlier runs of the session cost from a resumed run", async () => {
    createSessionFile(config, "sess-2");
    const { runner: r } = runner([[init("sess-2"), assistant("m1", { output_tokens: 50_000 }), result({ total_cost_usd: 2.75 })]]);
    const run = await r.run(request({ resumeSessionId: "sess-2", sessionCostBeforeUsd: 2.25 }));
    expect(run.costUsd).toBeCloseTo(0.5);
    expect(run.sessionCostUsd).toBe(2.75);
  });
});

describe("limits", () => {
  it("stops on timeout by interrupt and keeps the cost the result reports", async () => {
    const { runner: r, fake } = runner([[init("s-1"), assistant("m1", { output_tokens: 10_000 }), { hang: true }]], result({ subtype: "error_during_execution", total_cost_usd: 0.3 }));
    const run = await r.run(request({ timeoutMs: 20 }));
    expect(run.end).toEqual({ kind: "stopped", reason: "timeout" });
    expect(run.costUsd).toBe(0.3);
    expect(fake.calls[0]).toMatchObject({ interrupted: true });
  });

  it("aborts when the interrupt does not end the run, and still records the estimated cost", async () => {
    // Interrupt is ignored (null): only the abort ends the run, and an aborted run has no result message.
    const { runner: r, fake } = runner([[init("s-1"), assistant("m1", { output_tokens: 100_000 }), { hang: true }]], null);
    const run = await r.run(request({ timeoutMs: 20 }));
    expect(run.end).toEqual({ kind: "stopped", reason: "timeout" });
    expect(fake.calls[0]).toMatchObject({ interrupted: true, aborted: true });
    expect(run.costUsd).toBeCloseTo(1); // 100k output tokens at $10 per million
    expect(run.sessionCostUsd).toBeCloseTo(1);
  });

  it("stops when the estimated cost reaches the budget, counting each response once", async () => {
    const costs: number[] = [];
    const { runner: r } = runner([
      [
        init("s-1"),
        assistant("m1", { output_tokens: 40_000 }),
        assistant("m1", { output_tokens: 40_000 }), // same response, second content block
        assistant("m2", { output_tokens: 70_000 }),
        { hang: true },
      ],
    ], result({ subtype: "error_during_execution", total_cost_usd: 1.2 }));
    const run = await r.run(request({ budgetUsd: 1, onCost: (c) => costs.push(c) }));
    expect(run.end).toEqual({ kind: "stopped", reason: "ticket_budget" });
    expect(costs.slice(0, 2).map((c) => Number(c.toFixed(2)))).toEqual([0.4, 1.1]);
    expect(run.costUsd).toBe(1.2);
  });

  it("names the monthly budget when that is the cap that ran out", async () => {
    const byEstimate = runner([[init("s-1"), assistant("m1", { output_tokens: 200_000 }), { hang: true }]]);
    expect((await byEstimate.runner.run(request({ budgetUsd: 1, budgetKind: "monthly" }))).end).toEqual({ kind: "stopped", reason: "monthly_budget" });
    const bySdk = runner([[init("s-1"), result({ subtype: "error_max_budget_usd", total_cost_usd: 1.01 })]]);
    expect((await bySdk.runner.run(request({ budgetUsd: 1, budgetKind: "monthly" }))).end).toEqual({ kind: "stopped", reason: "monthly_budget" });
    const none = runner([]);
    expect(await none.runner.run(request({ budgetUsd: 0, budgetKind: "monthly" }))).toMatchObject({ end: { kind: "stopped", reason: "monthly_budget" }, costUsd: 0 });
    expect(none.fake.calls).toHaveLength(0);
  });

  it("stops when cancelled from outside", async () => {
    const controller = new AbortController();
    const { runner: r } = runner([[init("s-1"), { hang: true }]]);
    setTimeout(() => controller.abort(), 15);
    expect((await r.run(request({ signal: controller.signal }))).end).toEqual({ kind: "stopped", reason: "cancelled" });
  });
});

describe("run for a ticket", () => {
  const limits: Limits = { concurrency: 2, monthlyCostCapUsd: 200, budgetTimeZone: "UTC" };
  const runLimits = { ticketCostCapUsd: 10, monthlyCostCapUsd: 200, budgetTimeZone: "UTC", runTimeoutMs: 5_000 };
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let pool: pg.Pool;
  let tickets: TicketStore;
  let runs: RunStore;

  beforeAll(async () => {
    db = await testDatabase();
    pool = db.pool;
    tickets = new TicketStore(pool);
    runs = new RunStore(pool);
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(async () => {
    await pool.query("TRUNCATE runs, tickets, service_comments RESTART IDENTITY CASCADE");
    await tickets.claim("T-1", "ai/T-1", limits);
  });

  const go = (scripts: Step[][], over: Partial<typeof runLimits> = {}, onInterrupt?: Step | null) => {
    const { runner: r, fake } = runner(scripts, onInterrupt);
    const promise = runForTicket({ runner: r, tickets, runs, limits: { ...runLimits, ...over } }, { ticketKey: "T-1", worktree: "/work/T-1", prompt: "Do the ticket.", seedPrompt: async () => "SEEDED PROMPT" });
    return { promise, fake };
  };

  it("stores the session id when the run starts, before it ends", async () => {
    const { promise } = go([[init("s-live"), { hang: true }]], { runTimeoutMs: 150 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await tickets.get("T-1"))?.sessionId).toBe("s-live");
    expect((await promise).end.kind).toBe("stopped");
  });

  it("stores transcript, outcome, and cost after a finished run", async () => {
    const { promise } = go([[init("s-1"), assistant("m1", { output_tokens: 1000 }), result({ total_cost_usd: 0.42 })]]);
    expect(await promise).toMatchObject({ end: { kind: "finished" }, costUsd: 0.42, seeded: false });
    const [stored] = await runs.listForTicket("T-1");
    expect(stored).toMatchObject({ outcome: "finished", costUsd: 0.42 });
    expect(stored?.transcript).toHaveLength(3);
    expect(stored?.endedAt).not.toBeNull();
    expect(await tickets.get("T-1")).toMatchObject({ costUsd: 0.42, sessionId: "s-1", sessionCostUsd: 0.42 });
  });

  it("stores transcript and outcome after a failed run", async () => {
    const { promise } = go([[init("s-1"), assistant("m1", { output_tokens: 1000 }), { throws: "boom" }]]);
    expect((await promise).end.kind).toBe("error");
    const [stored] = await runs.listForTicket("T-1");
    expect(stored).toMatchObject({ outcome: "error" });
    expect(stored?.transcript).toHaveLength(2);
    expect(stored?.costUsd).toBeCloseTo(0.01);
  });

  it("stores transcript, outcome, and incurred cost after a stopped run", async () => {
    const { promise } = go([[init("s-1"), assistant("m1", { output_tokens: 300_000 }), { hang: true }]], { runTimeoutMs: 30 }, null);
    expect(await promise).toMatchObject({ end: { kind: "stopped", reason: "timeout" } });
    const [stored] = await runs.listForTicket("T-1");
    expect(stored).toMatchObject({ outcome: "stopped", costUsd: 3 });
    expect(stored?.transcript).toHaveLength(2);
    expect((await tickets.get("T-1"))?.costUsd).toBe(3);
    expect(await tickets.monthlySpend("UTC")).toBe(3);
  });

  it("gives a run the smaller of the ticket's and the month's remainder", async () => {
    await tickets.addCost("T-1", 4);
    expect(await runBudget({ tickets, limits: runLimits }, { costUsd: 4 })).toEqual({ budgetUsd: 6, budgetKind: "ticket" });
    const other = await runs.create("T-1");
    await runs.finish(other.id, "finished", 197, []);
    expect(await runBudget({ tickets, limits: runLimits }, { costUsd: 4 })).toEqual({ budgetUsd: 3, budgetKind: "monthly" });
    const { promise, fake } = go([[init("s-1"), assistant("m1", { output_tokens: 400_000 }), { hang: true }]]);
    expect((await promise).end).toEqual({ kind: "stopped", reason: "monthly_budget" });
    expect(fake.calls[0]?.options.maxBudgetUsd).toBe(3);
  });

  it("resumes the stored session and records only the new cost", async () => {
    createSessionFile(config, "s-keep");
    await tickets.setSession("T-1", "s-keep");
    await tickets.setSessionCost("T-1", 2);
    await tickets.addCost("T-1", 2);
    const { promise, fake } = go([[init("s-keep"), result({ total_cost_usd: 2.5 })]]);
    expect((await promise).costUsd).toBeCloseTo(0.5);
    expect(fake.calls[0]?.options.resume).toBe("s-keep");
    expect(await tickets.get("T-1")).toMatchObject({ costUsd: 2.5, sessionCostUsd: 2.5 });
  });

  it("starts a seeded session when the stored session file is gone", async () => {
    const file = createSessionFile(config, "s-lost");
    await tickets.setSession("T-1", "s-lost");
    await tickets.setSessionCost("T-1", 2);
    rmSync(file);
    const { promise, fake } = go([[init("s-new"), result({ total_cost_usd: 0.3 })]]);
    expect(await promise).toMatchObject({ end: { kind: "finished" }, seeded: true, costUsd: 0.3 });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.prompt).toBe("SEEDED PROMPT");
    expect(fake.calls[0]?.options.resume).toBeUndefined();
    expect(await tickets.get("T-1")).toMatchObject({ sessionId: "s-new", sessionCostUsd: 0.3 });
    const [stored] = await runs.listForTicket("T-1");
    expect(JSON.stringify(stored?.transcript)).toContain("could not be resumed");
  });
});
