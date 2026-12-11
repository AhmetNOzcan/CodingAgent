import type { AdoClient } from "../ado/client.js";
import type { AgentRunner } from "../agent/runner.js";
import type { Config, StateLabel } from "../config.js";
import type { RunStore } from "../db/runStore.js";
import type { TicketStore } from "../db/ticketStore.js";
import type { JiraClient, JiraComment } from "../jira/client.js";
import { postServiceComment, setStateLabel } from "../jira/tickets.js";
import type { ProtectedPaths } from "../policy/protected.js";
import type { Workspace } from "../workspace/workspace.js";
import type { Gate } from "./gate.js";

export interface Logger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

/** Everything the pipeline talks to. Tests replace the outward-facing parts. */
export interface Services {
  config: Config;
  tickets: TicketStore;
  runs: RunStore;
  jira: Pick<JiraClient, "search" | "getIssue" | "listComments" | "addComment" | "updateLabels">;
  ado: Pick<AdoClient, "findActivePullRequest" | "createPullRequest">;
  workspace: Pick<Workspace, "create" | "prepare" | "isPrepared" | "remove" | "changedFiles" | "commit" | "push" | "hasUnpushedCommits" | "diff" | "pathFor" | "fileAtHead" | "refreshDependencies">;
  runner: Pick<AgentRunner, "run">;
  gate: Gate;
  protectedPaths: ProtectedPaths;
  log: Logger;
}

/** Writes the ticket's state label to Jira and records that the label now matches the database. */
export async function syncLabel(services: Pick<Services, "jira" | "tickets">, key: string, label: StateLabel | null): Promise<void> {
  const issue = await services.jira.getIssue(key);
  await setStateLabel(services.jira, issue, label);
  await services.tickets.markLabelSynced(key);
}

/** Posts a comment as the service and remembers its id. */
export function comment(services: Pick<Services, "jira" | "tickets">, key: string, text: string): Promise<JiraComment> {
  return postServiceComment(services.jira, services.tickets, key, text);
}

/** Jira's plain-text markup for a block of literal output. */
export function codeBlock(text: string, limit = 6000): string {
  const trimmed = text.trim();
  return `{noformat}\n${trimmed.length > limit ? `(start omitted)\n${trimmed.slice(-limit)}` : trimmed}\n{noformat}`;
}
