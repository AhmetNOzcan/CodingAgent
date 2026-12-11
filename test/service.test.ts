import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TicketStore } from "../src/db/ticketStore.js";
import { TEST_DATABASE_URL, testDatabase } from "./helpers/db.js";

const projectRoot = resolve(import.meta.dirname, "..");

/** The built service as a child process, against a local stand-in for Jira and a private database schema. */
describe("service process", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let jira: Server;
  let root: string;
  const requests: string[] = [];

  beforeAll(async () => {
    execFileSync("npm", ["run", "build"], { cwd: projectRoot, stdio: "ignore" });
    db = await testDatabase();
    root = realpathSync(mkdtempSync(join(tmpdir(), "service-test-")));
    mkdirSync(join(root, "clone"));
    jira = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      res.setHeader("content-type", "application/json");
      if (req.url === "/rest/api/2/myself") res.end(JSON.stringify({ accountId: "acc-bot", displayName: "Bot" }));
      else if (req.url === "/rest/api/3/search/jql") res.end(JSON.stringify({ issues: [] }));
      else if (req.url?.startsWith("/rest/api/2/issue/T-1")) res.end(JSON.stringify({ key: "T-1", fields: { summary: "s", description: null, labels: ["aiagent", "ai-waiting"], assignee: { accountId: "acc-dev" }, status: { name: "To Do" } }, comments: [], total: 0 }));
      else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    await new Promise<void>((resolveListen) => jira.listen(0, "127.0.0.1", resolveListen));
  }, 60_000);

  afterAll(async () => {
    await new Promise((resolveClose) => jira.close(resolveClose));
    await db.drop();
    rmSync(root, { recursive: true, force: true });
  });

  const environment = (): Record<string, string> => ({
    PATH: process.env.PATH ?? "",
    DATABASE_URL: `${TEST_DATABASE_URL}?options=${encodeURIComponent(`-c search_path=${db.schema}`)}`,
    ANTHROPIC_API_KEY: "sk-test",
    JIRA_BASE_URL: `http://127.0.0.1:${(jira.address() as AddressInfo).port}`,
    JIRA_EMAIL: "bot@example.com",
    JIRA_API_TOKEN: "x",
    ADO_BASE_URL: "https://ado.example.com",
    ADO_COLLECTION: "c",
    ADO_PROJECT: "p",
    ADO_REPOSITORY: "r",
    ADO_TOKEN: "x",
    REPO_PATH: join(root, "clone"),
    WORKTREE_DIR: join(root, "worktrees"),
    SESSION_DIR: join(root, "sessions"),
    BOT_NAME: "AI Coding Agent",
    BOT_EMAIL: "bot@example.invalid",
    POLL_INTERVAL_SECONDS: "1",
  });

  it("starts, polls, and stops cleanly on SIGTERM, leaving a waiting ticket as it was", async () => {
    // A ticket waiting for an answer must be untouched by a start and a stop.
    const tickets = new TicketStore(db.pool);
    await tickets.claim("T-1", "ai/T-1", { concurrency: 1, monthlyCostCapUsd: 200, budgetTimeZone: "UTC" });
    await tickets.toWaiting("T-1", "c-1", new Date());
    await tickets.markLabelSynced("T-1");
    const before = await tickets.get("T-1");

    const child = spawn("node", ["dist/index.js"], { cwd: projectRoot, env: environment(), stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<number | null>((resolveExit) => child.on("exit", (code) => resolveExit(code)));

    const deadline = Date.now() + 15_000;
    while (!(output.includes("service started") && requests.includes("POST /rest/api/3/search/jql"))) {
      if (Date.now() > deadline) throw new Error(`service did not start:\n${output}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    const logged = output.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logged.find((line) => line.msg === "service started")).toMatchObject({ jiraUser: "Bot", trigger: "aiagent", concurrency: 1 });

    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(output).toContain('"signal":"SIGTERM"');
    expect(output).not.toMatch(/"level":50/);
    expect(await tickets.get("T-1")).toEqual(before);
    // Secrets never appear in the log.
    expect(output).not.toContain("sk-test");
  }, 30_000);

  it("refuses to start with incomplete configuration, naming the settings without printing values", async () => {
    const env = environment();
    delete env.JIRA_API_TOKEN;
    env.CONCURRENCY = "zero";
    const result = await new Promise<{ code: number | null; output: string }>((resolveRun) => {
      const child = spawn("node", ["dist/index.js"], { cwd: projectRoot, env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.on("exit", (code) => resolveRun({ code, output }));
    });
    expect(result.code).toBe(2);
    expect(result.output).toContain("JIRA_API_TOKEN");
    expect(result.output).toContain("CONCURRENCY");
    expect(result.output).not.toContain("sk-test");
  }, 15_000);
});
