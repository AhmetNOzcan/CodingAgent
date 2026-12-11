import { replyPrompt, requeuePrompt, seededPrompt, ticketPrompt } from "../agent/prompts.js";
import type { RunEnd } from "../agent/runner.js";
import { runForTicket } from "../agent/ticketRun.js";
import { STATE_LABELS } from "../config.js";
import type { ClaimKind, Ticket } from "../db/ticketStore.js";
import type { JiraIssue } from "../jira/client.js";
import { checkReplies } from "../jira/tickets.js";
import { PreparationError } from "../workspace/workspace.js";
import { deliver } from "./delivery.js";
import { failTicket, partialWorkNote, preservePartialWork } from "./failure.js";
import { codeBlock, comment, syncLabel, type Services } from "./services.js";

/**
 * Why a ticket is being worked on now: one of the claim kinds, `resume`
 * (its question was answered), or `recover` (the service restarted while it
 * was being worked on).
 */
export type WorkKind = ClaimKind | "resume" | "recover";

interface Active {
  controller: AbortController;
  done: Promise<void>;
  /** Set when the trigger label was removed, as opposed to the service shutting down. */
  cancelled: boolean;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const usd = (amount: number): string => `$${amount.toFixed(2)}`;

/** Runs tickets that are WORKING in the database through to a pull request, a question, or a failure. */
export class Pipeline {
  private readonly active = new Map<string, Active>();

  constructor(private readonly services: Services) {}

  isActive(key: string): boolean {
    return this.active.has(key);
  }

  /** Starts work on a ticket in the background. The ticket must already be WORKING in the database. */
  start(key: string, kind: WorkKind): void {
    if (this.active.has(key)) return;
    const controller = new AbortController();
    const entry: Active = { controller, cancelled: false, done: Promise.resolve() };
    entry.done = this.process(key, kind, entry)
      .catch((err: unknown) => this.services.log.error({ ticket: key, error: errorText(err) }, "ticket processing crashed"))
      .finally(() => this.active.delete(key));
    this.active.set(key, entry);
  }

  /** Resolves when no ticket is being processed. */
  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.all([...this.active.values()].map((entry) => entry.done));
  }

  /**
   * Stops every run without failing its ticket. Tickets stay WORKING, so the
   * next start picks them up again in the same session.
   */
  async shutdown(): Promise<void> {
    for (const entry of this.active.values()) entry.controller.abort();
    await this.idle();
  }

  /**
   * Cancels a ticket whose trigger label was removed: stops its run, keeps the
   * unfinished work where allowed, removes the service's label, and removes
   * the worktree. No pull request is opened.
   */
  async cancel(key: string): Promise<void> {
    const { services } = this;
    const entry = this.active.get(key);
    if (entry) {
      entry.cancelled = true;
      entry.controller.abort();
      await entry.done;
    }
    const ticket = await services.tickets.get(key);
    if (!ticket || (ticket.state !== "WORKING" && ticket.state !== "WAITING")) return;
    const partial = await preservePartialWork(services, key, ticket.branch);
    await services.tickets.toCancelled(key);
    services.log.info({ ticket: key, partial }, "ticket cancelled");
    try {
      await comment(services, key, `Work on this ticket was cancelled because the label ${services.config.jira.triggerLabel} was removed.\n\n${partialWorkNote(partial, ticket.branch)}`);
      await syncLabel(services, key, null);
    } catch (err) {
      services.log.error({ ticket: key, error: errorText(err) }, "could not finish cancelling on Jira; the next poll repairs the label");
    }
    try {
      await services.workspace.remove(key);
    } catch (err) {
      services.log.error({ ticket: key, error: errorText(err) }, "could not remove the worktree");
    }
  }

  private async process(key: string, kind: WorkKind, entry: Active): Promise<void> {
    const { services } = this;
    const stopped = (): boolean => entry.controller.signal.aborted;
    try {
      const ticket = await services.tickets.get(key);
      if (!ticket || ticket.state !== "WORKING") return;
      services.log.info({ ticket: key, kind }, "working on ticket");
      await syncLabel(services, key, STATE_LABELS.working);

      const issue = await services.jira.getIssue(key);
      const worktree = await this.prepareWorkspace(ticket);
      if (stopped()) return;

      const prompts = await this.prompts(ticket, issue, kind, worktree.fromExistingBranch, worktree.path);
      const runAgent = async (prompt: string): Promise<RunEnd> =>
        (
          await runForTicket(
            { runner: services.runner, tickets: services.tickets, runs: services.runs, limits: services.config.limits },
            { ticketKey: key, worktree: worktree.path, prompt, seedPrompt: () => prompts.seed(prompt), signal: entry.controller.signal },
          )
        ).end;

      let end = await runAgent(prompts.first);
      // A finished run goes to delivery, whose fix rounds can end in any other way.
      if (end.kind === "finished") {
        const delivery = await deliver(services, { issue, worktree: worktree.path, branch: ticket.branch, summary: end.summary, runAgent, stopped });
        if (delivery.kind === "delivered") return;
        if (delivery.kind === "failed") return await failTicket(services, key, delivery.reason);
        end = delivery.end;
      }
      await this.handleEnd(key, end, entry);
    } catch (err) {
      // A stopped run is not a failure: cancel() or the next start deals with the ticket.
      if (stopped()) return;
      const reason = err instanceof PreparationError ? `Preparing the workspace failed (flutter pub get):\n\n${codeBlock(err.output, 3000)}` : `Unexpected error: ${errorText(err)}`;
      await failTicket(services, key, reason);
    }
  }

  /** The ticket's worktree, created and prepared when it does not exist yet. */
  private async prepareWorkspace(ticket: Ticket): Promise<{ path: string; fromExistingBranch: boolean }> {
    const { workspace, tickets } = this.services;
    let worktree = await workspace.create(ticket.key, ticket.branch);
    if (worktree.reused && !(await workspace.isPrepared(worktree.path))) {
      // The service stopped between creating and preparing it; no agent has run in it, so start over.
      await workspace.remove(ticket.key);
      worktree = await workspace.create(ticket.key, ticket.branch);
    }
    await tickets.setWorktree(ticket.key, worktree.path);
    if (!worktree.reused) await workspace.prepare(worktree.path);
    return worktree;
  }

  /** The prompt for this run, and how to rebuild any prompt for a session that replaces a lost one. */
  private async prompts(ticket: Ticket, issue: JiraIssue, kind: WorkKind, fromExistingBranch: boolean, worktree: string): Promise<{ first: string; seed: (instruction: string) => Promise<string> }> {
    const { services } = this;
    const comments = await services.jira.listComments(ticket.key);
    const own = await services.tickets.serviceCommentIds(ticket.key);
    const full = ticketPrompt(issue, comments, own);
    const since = (from: Date | null) => checkReplies(comments, from ?? new Date(0), issue.assigneeAccountId, own).newComments;

    let first: string;
    if (kind === "resume") first = replyPrompt(since(ticket.questionAt));
    else if (kind === "requeue") first = requeuePrompt(since(ticket.prCommentAt));
    else if (kind === "recover" && ticket.sessionId) first = "The service was restarted while you were working on this ticket. Check the state of the worktree and continue where you left off.";
    else first = fromExistingBranch ? `${full}\n\nThe branch already holds earlier, unfinished work on this ticket. Inspect it with git log and git diff before continuing.` : full;

    return { first, seed: async (instruction) => seededPrompt(full, await services.workspace.diff(worktree), instruction) };
  }

  private async handleEnd(key: string, end: RunEnd, entry: Active): Promise<void> {
    const { services } = this;
    const { limits } = services.config;
    switch (end.kind) {
      case "finished":
        // Only reachable if delivery returned a finished end, which it does not.
        return failTicket(services, key, "Delivery ended without a result.");
      case "question": {
        const posted = await comment(services, key, `The AI agent needs an answer from the assignee to continue:\n\n${end.question}\n\nReply in a comment on this ticket.`);
        await services.tickets.toWaiting(key, posted.id, posted.created);
        await syncLabel(services, key, STATE_LABELS.waiting);
        services.log.info({ ticket: key }, "waiting for an answer");
        return;
      }
      case "not_doable":
        return failTicket(services, key, `The agent judged that this ticket cannot be done by it: ${end.summary}`);
      case "error":
        return failTicket(services, key, end.message);
      case "stopped": {
        const spent = usd((await services.tickets.get(key))?.costUsd ?? 0);
        if (end.reason === "timeout") return failTicket(services, key, `The run exceeded the time limit of ${Number((limits.runTimeoutMs / 60_000).toFixed(1))} minutes. (${spent} spent on this ticket.)`);
        if (end.reason === "ticket_budget") return failTicket(services, key, `The ticket's cost cap of ${usd(limits.ticketCostCapUsd)} was reached (${spent} spent).`);
        if (end.reason === "monthly_budget") return failTicket(services, key, `The monthly budget of ${usd(limits.monthlyCostCapUsd)} for all tickets was reached. (${spent} spent on this ticket.)`);
        // Cancelled: by label removal (cancel() cleans up) or by shutdown (the ticket stays WORKING).
        services.log.info({ ticket: key, byLabel: entry.cancelled }, "run stopped");
        return;
      }
    }
  }
}
