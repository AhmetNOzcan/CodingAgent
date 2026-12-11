import { createSdkMcpServer, query as sdkQuery, tool, type HookCallback, type Options, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { ProtectedPaths } from "../policy/protected.js";
import { buildSandboxSettings } from "../policy/sandbox.js";
import { AGENT_TOOLS, decideToolUse } from "../policy/toolPolicy.js";
import { costOfUsage } from "./pricing.js";
import { ASK_HUMAN_TOOL, systemPrompt } from "./prompts.js";

export type StopReason = "timeout" | "ticket_budget" | "monthly_budget" | "cancelled";

/** How a run ended. Never inferred from prose. */
export type RunEnd =
  | { kind: "finished"; summary: string }
  | { kind: "not_doable"; summary: string }
  | { kind: "question"; question: string }
  | { kind: "stopped"; reason: StopReason }
  | { kind: "error"; message: string; sessionMissing: boolean };

export interface RunRequest {
  worktree: string;
  prompt: string;
  /** Session to continue; omitted for a new session. */
  resumeSessionId?: string;
  /** The session's cumulative cost as last reported; results on resume include it. */
  sessionCostBeforeUsd?: number;
  /** Most this run may spend. */
  budgetUsd: number;
  /** Which cap `budgetUsd` came from, so a budget stop names the right one. */
  budgetKind: "ticket" | "monthly";
  timeoutMs: number;
  /** Aborting this stops the run (cancellation, shutdown). */
  signal?: AbortSignal;
  /** Called as soon as the session id is known. */
  onSessionId?: (sessionId: string) => void | Promise<void>;
  /** Called with the run's cost so far whenever it grows. */
  onCost?: (costUsd: number) => void;
}

export interface RunResult {
  end: RunEnd;
  /** What this run cost, excluding earlier runs of the same session. */
  costUsd: number;
  sessionId: string | null;
  /** The session's cumulative cost after this run. */
  sessionCostUsd: number;
  transcript: unknown[];
}

export interface RunnerOptions {
  config: Config;
  /** Files of the service itself that agent commands must never read (its `.env`). */
  serviceSecrets: readonly string[];
  /** Replaceable in tests. */
  queryFn?: (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;
  /** How long to wait for an interrupted run to end before aborting it. */
  interruptGraceMs?: number;
}

const OUTCOME_SCHEMA = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: ["finished", "not_doable", "asked_question"] },
    summary: { type: "string" },
  },
  required: ["outcome", "summary"],
  additionalProperties: false,
} as const;

/** Tools that are the service's own: the question tool, and the SDK tool the final structured result is delivered through. */
const SERVICE_TOOLS = [ASK_HUMAN_TOOL, "StructuredOutput"];

const SESSION_GONE = /no conversation found|session .*(not found|does not exist)|could not (find|resume) session/i;

/** True when the SDK's session file for `sessionId` exists under the service's session directory. */
export function sessionExists(sessionDir: string, sessionId: string): boolean {
  const projects = join(sessionDir, "projects");
  try {
    return readdirSync(projects).some((project) => existsSync(join(projects, project, `${sessionId}.jsonl`)));
  } catch {
    return false;
  }
}

/**
 * The agent's whole environment. Nothing is inherited: the Jira and Azure
 * DevOps credentials exist only in the service's own process.
 */
export function agentEnvironment(config: Config, base: Record<string, string | undefined> = process.env): Record<string, string> {
  const home = base.HOME ?? homedir();
  const toolDirs = [dirname(config.tools.flutter), dirname(config.tools.dart)].filter((dir) => dir !== ".");
  // Globally activated Dart tools such as `bloc` live in the pub cache.
  const pubBin = join(base.PUB_CACHE ?? join(home, ".pub-cache"), "bin");
  const path = [...new Set([...toolDirs, pubBin, "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(delimiter);
  return {
    PATH: path,
    HOME: home,
    ...(base.PUB_CACHE ? { PUB_CACHE: base.PUB_CACHE } : {}),
    ...(base.LANG ? { LANG: base.LANG } : {}),
    ANTHROPIC_API_KEY: config.anthropicApiKey,
    CLAUDE_CONFIG_DIR: config.repo.sessionDir,
    // Keep the Flutter tool from prompting or writing first-run files.
    FLUTTER_SUPPRESS_ANALYTICS: "true",
    CI: "true",
  };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class AgentRunner {
  private readonly protectedPaths: ProtectedPaths;
  private readonly queryFn: NonNullable<RunnerOptions["queryFn"]>;
  private readonly interruptGraceMs: number;

  constructor(private readonly options: RunnerOptions) {
    this.protectedPaths = new ProtectedPaths(options.config.policy.protectedPaths);
    this.queryFn = options.queryFn ?? sdkQuery;
    this.interruptGraceMs = options.interruptGraceMs ?? 20_000;
  }

  /** SDK options for one run. Exposed for tests. */
  buildOptions(request: RunRequest, abortController: AbortController, recordQuestion: (question: string) => void): Options {
    const { config } = this.options;
    const policy: HookCallback = async (input) => {
      if (input.hook_event_name !== "PreToolUse") return {};
      const decision = decideToolUse(input.tool_name, input.tool_input, {
        worktree: request.worktree,
        cwd: input.cwd,
        allowlist: config.policy.commandAllowlist,
        protectedPaths: this.protectedPaths,
        serviceTools: SERVICE_TOOLS,
      });
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision.allow ? "allow" : "deny",
          ...(decision.allow ? {} : { permissionDecisionReason: decision.reason }),
        },
      };
    };
    const askHuman = tool(
      "ask_human",
      "Ask the ticket's assignee one question that blocks the work. The answer arrives later, in this same session. After calling this, stop and end your turn.",
      { question: z.string().min(1).describe("One clear, self-contained question for the ticket's assignee.") },
      async (args) => {
        recordQuestion(args.question);
        return { content: [{ type: "text", text: "Question recorded and will be posted on the ticket. Stop working now and end your turn with outcome `asked_question`." }] };
      },
    );
    const resumed = request.resumeSessionId !== undefined;
    return {
      model: config.model,
      cwd: request.worktree,
      // Settings, hooks, skills, and agents come from the clone on the base branch, never from the ticket branch.
      projectConfigRoot: config.repo.path,
      settingSources: ["project"],
      settings: { cleanupPeriodDays: 3650 },
      env: agentEnvironment(config),
      systemPrompt: { type: "preset", preset: "claude_code", append: systemPrompt(config.policy.commandAllowlist) },
      tools: [...AGENT_TOOLS],
      disallowedTools: ["WebFetch", "WebSearch"],
      mcpServers: { service: createSdkMcpServer({ name: "service", tools: [askHuman] }) },
      hooks: { PreToolUse: [{ hooks: [policy] }] },
      // Whatever the hook did not decide, including sandbox network requests, is refused.
      canUseTool: async () => ({ behavior: "deny", message: "Not permitted by the service." }),
      sandbox: buildSandboxSettings(config.sandbox, this.options.serviceSecrets),
      outputFormat: { type: "json_schema", schema: OUTCOME_SCHEMA },
      // On resume the SDK's figures cover the whole session, so the session's earlier cost is added to the limit.
      maxBudgetUsd: request.budgetUsd + (resumed ? (request.sessionCostBeforeUsd ?? 0) : 0),
      abortController,
      ...(resumed ? { resume: request.resumeSessionId as string } : {}),
    };
  }

  async run(request: RunRequest): Promise<RunResult> {
    const { config } = this.options;
    const sessionBefore = request.resumeSessionId ? (request.sessionCostBeforeUsd ?? 0) : 0;
    const transcript: unknown[] = [];
    const budgetStop: StopReason = request.budgetKind === "monthly" ? "monthly_budget" : "ticket_budget";

    if (request.resumeSessionId && !sessionExists(config.repo.sessionDir, request.resumeSessionId)) {
      return {
        end: { kind: "error", message: `Session ${request.resumeSessionId} no longer exists`, sessionMissing: true },
        costUsd: 0,
        sessionId: null,
        sessionCostUsd: 0,
        transcript,
      };
    }
    if (request.budgetUsd <= 0) {
      return { end: { kind: "stopped", reason: budgetStop }, costUsd: 0, sessionId: request.resumeSessionId ?? null, sessionCostUsd: sessionBefore, transcript };
    }

    const abortController = new AbortController();
    let question: string | null = null;
    let sessionId: string | null = request.resumeSessionId ?? null;
    let stopReason: StopReason | null = null;
    let estimated = 0;
    const usageByMessage = new Map<string, number>();
    let reported: number | null = null;
    let end: RunEnd | null = null;
    let sawAssistant = false;
    let graceTimer: NodeJS.Timeout | undefined;

    // The prompt is a stream so the run can be interrupted; it stays open until the run is over.
    let closeInput: () => void = () => undefined;
    const inputClosed = new Promise<void>((resolve) => (closeInput = resolve));
    async function* input(): AsyncGenerator<SDKUserMessage> {
      yield { type: "user", message: { role: "user", content: request.prompt }, parent_tool_use_id: null, session_id: "" } as SDKUserMessage;
      await inputClosed;
    }

    let q: Query | undefined;
    const stop = (reason: StopReason): void => {
      if (stopReason !== null || end !== null) return;
      stopReason = reason;
      // Ask the run to end so it still reports a result; abort if it does not.
      graceTimer = setTimeout(() => abortController.abort(), this.interruptGraceMs);
      if (q) q.interrupt().catch(() => abortController.abort());
      else abortController.abort();
    };
    const timeout = setTimeout(() => stop("timeout"), request.timeoutMs);
    const onCancel = (): void => stop("cancelled");
    if (request.signal?.aborted) onCancel();
    else request.signal?.addEventListener("abort", onCancel, { once: true });

    try {
      q = this.queryFn({ prompt: input(), options: this.buildOptions(request, abortController, (text) => (question = text)) });
      if (stopReason !== null) q.interrupt().catch(() => abortController.abort());
      for await (const message of q as AsyncIterable<SDKMessage>) {
        if (message.type === "stream_event") continue;
        transcript.push(message);

        if (message.type === "system" && message.subtype === "init") {
          if (message.session_id !== sessionId) {
            sessionId = message.session_id;
          }
          await request.onSessionId?.(message.session_id);
        } else if (message.type === "assistant") {
          sawAssistant = true;
          // One API response arrives as several messages with the same id; its usage counts once.
          const cost = costOfUsage(message.message.usage, message.message.model);
          const previous = usageByMessage.get(message.message.id) ?? 0;
          if (cost > previous) {
            usageByMessage.set(message.message.id, cost);
            estimated += cost - previous;
            request.onCost?.(estimated);
            if (estimated >= request.budgetUsd) stop(budgetStop);
          }
        } else if (message.type === "result") {
          reported = message.total_cost_usd;
          if (stopReason !== null) {
            end = { kind: "stopped", reason: stopReason };
          } else if (message.subtype === "error_max_budget_usd") {
            end = { kind: "stopped", reason: budgetStop };
          } else if (question !== null) {
            end = { kind: "question", question };
          } else if (message.subtype === "success") {
            end = parseOutcome(message.structured_output);
          } else {
            const detail = "errors" in message && Array.isArray(message.errors) ? message.errors.join("; ") : "";
            end = {
              kind: "error",
              message: `The agent run ended with ${message.subtype}${detail ? `: ${detail}` : ""}`,
              sessionMissing: request.resumeSessionId !== undefined && !sawAssistant && SESSION_GONE.test(detail),
            };
          }
          break;
        }
      }
    } catch (err) {
      if (stopReason === null) {
        const message = errorText(err);
        end = { kind: "error", message: `The agent run failed: ${message}`, sessionMissing: request.resumeSessionId !== undefined && !sawAssistant && SESSION_GONE.test(message) };
      }
    } finally {
      clearTimeout(timeout);
      clearTimeout(graceTimer);
      request.signal?.removeEventListener("abort", onCancel);
      closeInput();
      // Make sure nothing the run started outlives it.
      if (!abortController.signal.aborted) abortController.abort();
    }

    if (end === null) {
      end = stopReason !== null ? { kind: "stopped", reason: stopReason } : question !== null ? { kind: "question", question } : { kind: "error", message: "The agent run ended without a result", sessionMissing: false };
    }

    // A reported figure is cumulative for the session; without one (aborted run) the estimate stands.
    let costUsd = estimated;
    let sessionCostUsd = sessionBefore + estimated;
    if (reported !== null) {
      const difference = reported - sessionBefore;
      costUsd = difference >= 0 ? difference : reported;
      sessionCostUsd = Math.max(reported, sessionBefore);
    }
    if (costUsd !== estimated) request.onCost?.(costUsd);
    return { end, costUsd, sessionId, sessionCostUsd, transcript };
  }
}

function parseOutcome(structured: unknown): RunEnd {
  const value = (structured !== null && typeof structured === "object" ? structured : {}) as Record<string, unknown>;
  const summary = typeof value.summary === "string" ? value.summary.trim() : "";
  if ((value.outcome === "finished" || value.outcome === "not_doable") && summary !== "") {
    return { kind: value.outcome, summary };
  }
  if (value.outcome === "asked_question") {
    return { kind: "error", message: "The agent reported a question but did not record one with ask_human", sessionMissing: false };
  }
  return { kind: "error", message: "The agent run ended without a valid structured result", sessionMissing: false };
}
