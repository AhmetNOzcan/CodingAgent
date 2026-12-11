import { existsSync } from "node:fs";
import { STATE_LABELS } from "../config.js";
import { comment, syncLabel, type Services } from "./services.js";

export interface PartialWork {
  /** True when the branch was pushed with the unfinished work. */
  pushed: boolean;
  /** Protected files among the changes; when not empty nothing was pushed. */
  protectedFiles: string[];
  /** Why saving failed, when it did. */
  error?: string;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Commits and pushes whatever the agent left in the worktree, without opening
 * a pull request. Nothing is pushed when a protected path is among the changes.
 */
export async function preservePartialWork(services: Pick<Services, "workspace" | "protectedPaths">, key: string, branch: string): Promise<PartialWork> {
  const worktree = services.workspace.pathFor(key);
  if (!existsSync(worktree)) return { pushed: false, protectedFiles: [] };
  try {
    const changed = await services.workspace.changedFiles(worktree);
    const protectedFiles = services.protectedPaths.filter(changed);
    if (protectedFiles.length > 0) return { pushed: false, protectedFiles };
    await services.workspace.commit(worktree, changed, `${key}: unfinished work by the AI agent`);
    if (!(await services.workspace.hasUnpushedCommits(worktree, branch))) return { pushed: false, protectedFiles: [] };
    await services.workspace.push(worktree, branch);
    return { pushed: true, protectedFiles: [] };
  } catch (err) {
    return { pushed: false, protectedFiles: [], error: errorText(err) };
  }
}

/** The sentence about unfinished work that ends a failure or cancellation comment. */
export function partialWorkNote(partial: PartialWork, branch: string): string {
  if (partial.pushed) return `Unfinished work was pushed to the branch ${branch}. No pull request was opened.`;
  if (partial.protectedFiles.length > 0) return `The work was not preserved, because it changes protected files:\n${partial.protectedFiles.map((file) => `- ${file}`).join("\n")}`;
  if (partial.error) return `The unfinished work could not be pushed: ${partial.error}`;
  return "There were no changes to preserve.";
}

/**
 * The one way a ticket fails: keep the unfinished work where that is allowed,
 * record the failure (which frees the slot), say why on the ticket, set
 * `ai-failed`, and remove the worktree. Never opens a pull request.
 */
export async function failTicket(services: Services, key: string, reason: string): Promise<void> {
  const ticket = await services.tickets.get(key);
  if (!ticket || (ticket.state !== "WORKING" && ticket.state !== "WAITING")) return;
  const partial = await preservePartialWork(services, key, ticket.branch);
  await services.tickets.toFailed(key, reason);
  services.log.warn({ ticket: key, reason, partial }, "ticket failed");

  // The database is already right; each of these is retried or repaired separately if it fails.
  try {
    await comment(services, key, [`The AI agent stopped working on this ticket.`, `Reason: ${reason}`, partialWorkNote(partial, ticket.branch), `To try again, remove the label ${STATE_LABELS.failed}.`].join("\n\n"));
  } catch (err) {
    services.log.error({ ticket: key, error: errorText(err) }, "could not post the failure comment");
  }
  try {
    await syncLabel(services, key, STATE_LABELS.failed);
  } catch (err) {
    services.log.error({ ticket: key, error: errorText(err) }, "could not set ai-failed; the next poll will");
  }
  try {
    await services.workspace.remove(key);
  } catch (err) {
    services.log.error({ ticket: key, error: errorText(err) }, "could not remove the worktree");
  }
}
