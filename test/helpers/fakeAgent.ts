import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../../src/config.js";

/** A configuration with harmless values and a temporary session directory. */
export function testConfig(over: Record<string, string> = {}): Config {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-test-")));
  return loadConfig({
    DATABASE_URL: "postgres://agent:agent@127.0.0.1:5433/jira_coding_agent",
    ANTHROPIC_API_KEY: "sk-test",
    JIRA_BASE_URL: "https://example.atlassian.net",
    JIRA_EMAIL: "bot@example.com",
    JIRA_API_TOKEN: "jira-secret",
    ADO_BASE_URL: "https://ado.example.com",
    ADO_COLLECTION: "DefaultCollection",
    ADO_PROJECT: "Project",
    ADO_REPOSITORY: "Repo",
    ADO_TOKEN: "ado-secret",
    REPO_PATH: join(root, "clone"),
    WORKTREE_DIR: join(root, "worktrees"),
    SESSION_DIR: join(root, "sessions"),
    BOT_NAME: "AI Coding Agent",
    BOT_EMAIL: "bot@example.invalid",
    ...over,
  });
}

/** Creates the file the SDK would have written for a session, so a resume passes the existence check. */
export function createSessionFile(config: Config, sessionId: string): string {
  const dir = join(config.repo.sessionDir, "projects", "-some-worktree");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, "");
  return file;
}

export type Step =
  | { message: Record<string, unknown> }
  /** Waits until the run is interrupted or aborted. */
  | { hang: true }
  | { throws: string }
  /** Calls the service's ask_human tool the way the model would. */
  | { ask: string };

export const init = (sessionId: string): Step => ({ message: { type: "system", subtype: "init", session_id: sessionId } });
export const assistant = (id: string, usage: Record<string, number>, model = "claude-sonnet-5-5"): Step => ({
  message: { type: "assistant", session_id: "s", message: { id, model, usage, content: [] } },
});
export const result = (over: Record<string, unknown> = {}): Step => ({
  message: { type: "result", subtype: "success", total_cost_usd: 0, structured_output: { outcome: "finished", summary: "Done." }, ...over },
});

export interface FakeQuery {
  queryFn: (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;
  /** One entry per query() call. */
  calls: Array<{ options: Options; prompt: string; interrupted: boolean; aborted: boolean }>;
}

/**
 * Stands in for the SDK's query(): replays scripted messages, one script per
 * call. An interrupt ends a hanging script with `onInterrupt` (a result, as
 * the SDK does); an abort ends it by throwing, with no result.
 */
export function fakeQuery(scripts: Step[][], onInterrupt: Step | null = result({ subtype: "error_during_execution", total_cost_usd: 0 })): FakeQuery {
  const calls: FakeQuery["calls"] = [];
  const queryFn: FakeQuery["queryFn"] = ({ prompt, options }) => {
    const script = scripts.shift();
    if (!script) throw new Error("unexpected query() call");
    const call = { options, prompt: "", interrupted: false, aborted: false };
    calls.push(call);
    let wake: () => void = () => undefined;
    const woken = new Promise<void>((resolve) => (wake = resolve));
    options.abortController?.signal.addEventListener("abort", () => {
      call.aborted = true;
      wake();
    });
    async function* generate(): AsyncGenerator<unknown> {
      const first = await prompt[Symbol.asyncIterator]().next();
      const content = (first.value as SDKUserMessage | undefined)?.message.content;
      call.prompt = typeof content === "string" ? content : JSON.stringify(content);
      for (const step of script as Step[]) {
        if ("message" in step) yield step.message;
        else if ("throws" in step) throw new Error(step.throws);
        else if ("ask" in step) {
          const server = (options.mcpServers as unknown as Record<string, { instance: { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<unknown> }> } }>).service;
          await server?.instance._registeredTools.ask_human?.handler({ question: step.ask }, {});
        } else {
          await woken;
          if (call.interrupted && !call.aborted && onInterrupt && "message" in onInterrupt) {
            yield onInterrupt.message;
            return;
          }
          throw new Error("Claude Code process aborted by user");
        }
      }
    }
    const generator = generate();
    return Object.assign(generator, {
      interrupt: async () => {
        call.interrupted = true;
        if (onInterrupt) wake();
      },
    }) as unknown as Query;
  };
  return { queryFn, calls };
}
