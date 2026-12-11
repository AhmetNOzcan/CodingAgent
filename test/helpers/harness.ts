import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PullRequest } from "../../src/ado/client.js";
import type { RunEnd, RunRequest, RunResult } from "../../src/agent/runner.js";
import type { Config } from "../../src/config.js";
import { RunStore } from "../../src/db/runStore.js";
import { TicketStore } from "../../src/db/ticketStore.js";
import type { JiraComment, JiraIssue } from "../../src/jira/client.js";
import type { GateFailure } from "../../src/pipeline/gate.js";
import { Pipeline } from "../../src/pipeline/pipeline.js";
import { Poller } from "../../src/pipeline/poller.js";
import type { Services } from "../../src/pipeline/services.js";
import { ProtectedPaths } from "../../src/policy/protected.js";
import { Workspace } from "../../src/workspace/workspace.js";
import { testDatabase } from "./db.js";
import { testConfig } from "./fakeAgent.js";

/** Plain git for fixtures and assertions; the code under test uses its own runner. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** An in-memory Jira holding tickets, labels, and comments, with a clock that only moves forward. */
export class FakeJira {
  readonly botAccountId = "acc-dev";
  private readonly issues = new Map<string, { issue: JiraIssue; comments: JiraComment[] }>();
  private clock = Date.parse("2026-12-01T08:00:00Z");
  private nextId = 1000;
  /** Every write the service made, in order. */
  readonly writes: string[] = [];
  failWrites = false;

  private tick(): Date {
    this.clock += 60_000;
    return new Date(this.clock);
  }

  add(key: string, over: Partial<JiraIssue> = {}): void {
    this.issues.set(key, {
      issue: { key, summary: `Summary of ${key}`, description: `Description of ${key}`, labels: ["aiagent"], assigneeAccountId: "acc-dev", assigneeName: "Dev", status: "To Do", ...over },
      comments: [],
    });
  }

  private entry(key: string): { issue: JiraIssue; comments: JiraComment[] } {
    const entry = this.issues.get(key);
    if (!entry) throw new Error(`no such issue ${key}`);
    return entry;
  }

  labels(key: string): string[] {
    return [...this.entry(key).issue.labels].sort();
  }

  setLabels(key: string, labels: string[]): void {
    this.entry(key).issue.labels = [...labels];
  }

  removeLabel(key: string, label: string): void {
    this.setLabels(key, this.entry(key).issue.labels.filter((l) => l !== label));
  }

  reassign(key: string, accountId: string | null): void {
    this.entry(key).issue.assigneeAccountId = accountId;
  }

  /** A comment written by a person. */
  humanComment(key: string, accountId: string, body: string): JiraComment {
    const comment: JiraComment = { id: String(this.nextId++), authorAccountId: accountId, authorName: `User ${accountId}`, body, created: this.tick() };
    this.entry(key).comments.push(comment);
    return comment;
  }

  comments(key: string): JiraComment[] {
    return [...this.entry(key).comments];
  }

  lastComment(key: string): string {
    return this.entry(key).comments.at(-1)?.body ?? "";
  }

  issue(key: string): JiraIssue {
    return { ...this.entry(key).issue, labels: [...this.entry(key).issue.labels] };
  }

  // --- the part of JiraClient the service uses ---
  async search(): Promise<JiraIssue[]> {
    return [...this.issues.values()].map(({ issue }) => ({ ...issue, labels: [...issue.labels], description: "" }));
  }
  async getIssue(key: string): Promise<JiraIssue> {
    return this.issue(key);
  }
  async listComments(key: string): Promise<JiraComment[]> {
    return this.comments(key);
  }
  async addComment(key: string, body: string): Promise<JiraComment> {
    if (this.failWrites) throw new Error("Jira is unavailable");
    // The service posts with a developer's account, the same one that is the assignee by default.
    const comment: JiraComment = { id: String(this.nextId++), authorAccountId: this.botAccountId, authorName: "Dev", body, created: this.tick() };
    this.entry(key).comments.push(comment);
    this.writes.push(`comment ${key}`);
    return comment;
  }
  async updateLabels(key: string, change: { add?: string[]; remove?: string[] }): Promise<void> {
    if ((change.add ?? []).length + (change.remove ?? []).length === 0) return;
    if (this.failWrites) throw new Error("Jira is unavailable");
    const issue = this.entry(key).issue;
    issue.labels = issue.labels.filter((label) => !(change.remove ?? []).includes(label));
    for (const label of change.add ?? []) if (!issue.labels.includes(label)) issue.labels.push(label);
    this.writes.push(`labels ${key} +${(change.add ?? []).join(",")} -${(change.remove ?? []).join(",")}`);
  }
}

/** An in-memory Azure DevOps holding pull requests. */
export class FakeAdo {
  readonly pullRequests: Array<PullRequest & { branch: string; target: string; title: string; description: string }> = [];
  failCreate: string | null = null;

  async findActivePullRequest(branch: string): Promise<PullRequest | null> {
    return this.pullRequests.find((pr) => pr.branch === branch && pr.status === "active") ?? null;
  }
  async createPullRequest(input: { sourceBranch: string; targetBranch: string; title: string; description: string }): Promise<PullRequest> {
    if (this.failCreate) throw new Error(this.failCreate);
    const id = this.pullRequests.length + 1;
    const pr = { id, url: `https://ado.example.com/pr/${id}`, status: "active", branch: input.sourceBranch, target: input.targetBranch, title: input.title, description: input.description };
    this.pullRequests.push(pr);
    return pr;
  }
}

export interface AgentContext {
  request: RunRequest;
  /** Writes a file in the ticket's worktree, as the agent would. */
  write: (path: string, content: string) => void;
  /** Resolves when the run is told to stop. */
  untilStopped: () => Promise<void>;
}
export type Behaviour = (context: AgentContext) => Promise<RunEnd | { end: RunEnd; costUsd: number }> | RunEnd | { end: RunEnd; costUsd: number };

export const finished = (summary = "Implemented the change."): RunEnd => ({ kind: "finished", summary });
export const asks = (question: string): RunEnd => ({ kind: "question", question });

/** Stands in for the agent: each run takes the next scripted behaviour. */
export class FakeAgent {
  private readonly queue: Behaviour[] = [];
  readonly calls: RunRequest[] = [];
  private sessions = 0;
  private readonly sessionCost = new Map<string, number>();

  next(...behaviours: Behaviour[]): this {
    this.queue.push(...behaviours);
    return this;
  }

  get pending(): number {
    return this.queue.length;
  }

  async run(request: RunRequest): Promise<RunResult> {
    this.calls.push(request);
    const behaviour = this.queue.shift();
    if (!behaviour) throw new Error(`unexpected agent run with prompt: ${request.prompt.slice(0, 80)}`);
    const sessionId = request.resumeSessionId ?? `session-${++this.sessions}`;
    await request.onSessionId?.(sessionId);
    const outcome = await behaviour({
      request,
      write: (path, content) => {
        const file = join(request.worktree, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      },
      untilStopped: () =>
        new Promise<void>((resolve) => {
          if (request.signal?.aborted) resolve();
          else request.signal?.addEventListener("abort", () => resolve(), { once: true });
        }),
    });
    const { end, costUsd } = "end" in outcome ? outcome : { end: outcome, costUsd: 0.25 };
    const sessionCostUsd = (this.sessionCost.get(sessionId) ?? 0) + costUsd;
    this.sessionCost.set(sessionId, sessionCostUsd);
    return { end, costUsd, sessionId, sessionCostUsd, transcript: [{ type: "fake", prompt: request.prompt, end }] };
  }
}

export interface Harness {
  config: Config;
  services: Services;
  jira: FakeJira;
  ado: FakeAdo;
  agent: FakeAgent;
  tickets: TicketStore;
  runs: RunStore;
  pipeline: Pipeline;
  poller: Poller;
  /** Results the gate returns on successive calls; an empty queue means the checks pass. */
  gateResults: GateFailure[][];
  gateCalls: number;
  origin: string;
  /** Replaces the `flutter` stand-in; the body runs in the worktree. */
  stubFlutter: (body: string) => void;
  /** One poll, then waits until no ticket is being processed. */
  poll: () => Promise<void>;
  /** A second service over the same database, repository, and Jira, as after a restart. */
  restart: () => { pipeline: Pipeline; poller: Poller; agent: FakeAgent };
  logs: Array<{ level: string; message: string; fields: Record<string, unknown> }>;
  cleanup: () => Promise<void>;
}

/** A whole service with a real database and real git repositories, and stand-ins for Jira, Azure DevOps, and the agent. */
export async function createHarness(env: Record<string, string> = {}): Promise<Harness> {
  const config = testConfig(env);
  const root = dirname(config.repo.path);
  const origin = join(root, "origin.git");
  const flutter = join(root, "flutter-stub");
  const stubFlutter = (body: string): void => {
    writeFileSync(flutter, `#!/bin/sh\n${body}\n`);
    chmodSync(flutter, 0o755);
  };
  stubFlutter("exit 0");

  const seed = join(root, "seed");
  mkdirSync(join(seed, "lib"), { recursive: true });
  mkdirSync(join(seed, "tool"));
  git(seed, "init", "--quiet");
  writeFileSync(join(seed, "pubspec.yaml"), "name: sample\nworkspace:\n  - packages/home\n  - packages/ui\n");
  for (const name of ["home", "ui"]) {
    mkdirSync(join(seed, "packages", name), { recursive: true });
    writeFileSync(join(seed, "packages", name, "pubspec.yaml"), `name: ${name}\nversion: 0.0.1\nresolution: workspace\n\ndependencies:\n  flutter:\n    sdk: flutter\n  equatable: any\n`);
  }
  writeFileSync(join(seed, "pubspec.lock"), "lock v1\n");
  writeFileSync(join(seed, "lib", "a.dart"), "// a\n");
  writeFileSync(join(seed, "tool", "verify.sh"), "#!/bin/sh\nexit 0\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "initial");
  git(root, "clone", "--quiet", "--bare", seed, origin);
  git(root, "clone", "--quiet", origin, config.repo.path);

  const db = await testDatabase();
  const jira = new FakeJira();
  const ado = new FakeAdo();
  const agent = new FakeAgent();
  const logs: Harness["logs"] = [];
  const log = (level: string) => (fields: Record<string, unknown>, message: string) => void logs.push({ level, message, fields });
  const harness = { gateResults: [] as GateFailure[][], gateCalls: 0 };

  const build = (runner: FakeAgent): { services: Services; pipeline: Pipeline; poller: Poller } => {
    const services: Services = {
      config,
      tickets: new TicketStore(db.pool),
      runs: new RunStore(db.pool),
      jira,
      ado,
      workspace: new Workspace({ repoPath: config.repo.path, worktreeDir: config.repo.worktreeDir, baseBranch: "main", botName: config.repo.botName, botEmail: config.repo.botEmail, flutterBin: flutter }),
      runner,
      gate: async () => {
        harness.gateCalls++;
        return harness.gateResults.shift() ?? [];
      },
      protectedPaths: new ProtectedPaths(config.policy.protectedPaths),
      log: { info: log("info"), warn: log("warn"), error: log("error") },
    };
    const pipeline = new Pipeline(services);
    return { services, pipeline, poller: new Poller(services, pipeline) };
  };
  const first = build(agent);

  return {
    config,
    services: first.services,
    jira,
    ado,
    agent,
    tickets: first.services.tickets,
    runs: first.services.runs,
    pipeline: first.pipeline,
    poller: first.poller,
    get gateResults() {
      return harness.gateResults;
    },
    get gateCalls() {
      return harness.gateCalls;
    },
    origin,
    stubFlutter,
    poll: async () => {
      await first.poller.tick();
      await first.pipeline.idle();
    },
    restart: () => {
      const runner = new FakeAgent();
      return { ...build(runner), agent: runner };
    },
    logs,
    cleanup: async () => {
      await first.pipeline.shutdown();
      await db.drop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** True when the branch exists on the remote. */
export function remoteHas(harness: Pick<Harness, "origin">, branch: string): boolean {
  return git(harness.origin, "branch", "--list", branch).trim() !== "";
}

/** Files changed by the newest commit of a branch on the remote. */
export function lastCommitFiles(harness: Pick<Harness, "origin">, branch: string): string[] {
  return git(harness.origin, "show", "--name-only", "--format=", branch).trim().split("\n").filter(Boolean).sort();
}

/** Waits until `condition` holds. */
export async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
