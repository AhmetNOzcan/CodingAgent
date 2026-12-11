import { branchFor, STATE_LABELS, type StateLabel } from "../config.js";
import type { Limits, Ticket } from "../db/ticketStore.js";
import { checkReplies, isEligible, setStateLabel, stateLabelsOf } from "../jira/tickets.js";
import type { Pipeline } from "./pipeline.js";
import { syncLabel, type Services } from "./services.js";

const LABEL_OF: Record<Ticket["state"], StateLabel | null> = {
  WORKING: STATE_LABELS.working,
  WAITING: STATE_LABELS.waiting,
  PR_OPEN: STATE_LABELS.prOpen,
  FAILED: STATE_LABELS.failed,
  CANCELLED: null,
};

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The polling loop: reconcile Jira with the database, resume answered tickets, then claim new ones. */
export class Poller {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly services: Services,
    private readonly pipeline: Pipeline,
  ) {}

  private get limits(): Limits {
    const { concurrency, monthlyCostCapUsd, budgetTimeZone } = this.services.config.limits;
    return { concurrency, monthlyCostCapUsd, budgetTimeZone };
  }

  /**
   * Run once at start, before the first poll: closes run records left open by
   * a stop mid-run and continues every ticket the database holds as WORKING.
   */
  async recover(): Promise<void> {
    const { services } = this;
    const closed = await services.runs.closeUnfinished();
    const working = await services.tickets.listByState("WORKING");
    if (closed > 0 || working.length > 0) services.log.info({ closedRuns: closed, tickets: working.map((ticket) => ticket.key) }, "recovering after a restart");
    for (const ticket of working) this.pipeline.start(ticket.key, "recover");
  }

  /** One poll. Steps are independent: a failure in one ticket or step does not stop the others. */
  async tick(): Promise<void> {
    await this.step("reconcile", () => this.reconcile());
    let exhausted = false;
    await this.step("budget", async () => {
      exhausted = (await this.services.tickets.monthlySpend(this.limits.budgetTimeZone)) >= this.limits.monthlyCostCapUsd;
    });
    if (exhausted) {
      this.services.log.warn({ cap: this.limits.monthlyCostCapUsd }, "monthly budget exhausted; not resuming or claiming");
      return;
    }
    await this.step("resume", () => this.resume());
    await this.step("claim", () => this.claim());
  }

  private async step(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.services.log.error({ step: name, error: errorText(err) }, "poll step failed");
    }
  }

  /** Compares Jira's labels with the database: cancels, and repairs labels. Never starts agent work. */
  private async reconcile(): Promise<void> {
    const { services } = this;
    const trigger = services.config.jira.triggerLabel;
    for (const ticket of await services.tickets.listByState("WORKING", "WAITING")) {
      try {
        const issue = await services.jira.getIssue(ticket.key);
        if (!issue.labels.includes(trigger)) {
          await this.pipeline.cancel(ticket.key);
          continue;
        }
        // A state label removed by hand, or one that was never written, is put back.
        const expected = LABEL_OF[ticket.state];
        const present = stateLabelsOf(issue);
        if (present.length !== 1 || present[0] !== expected) {
          await setStateLabel(services.jira, issue, expected);
          services.log.info({ ticket: ticket.key, label: expected }, "state label restored");
        }
        if (!ticket.labelSynced) await services.tickets.markLabelSynced(ticket.key);
      } catch (err) {
        services.log.error({ ticket: ticket.key, error: errorText(err) }, "reconcile failed for ticket");
      }
    }
    // A finished, failed, or cancelled ticket whose label write failed would otherwise look eligible again.
    for (const ticket of await services.tickets.listUnsynced("PR_OPEN", "FAILED", "CANCELLED")) {
      try {
        await syncLabel(services, ticket.key, LABEL_OF[ticket.state]);
      } catch (err) {
        services.log.error({ ticket: ticket.key, error: errorText(err) }, "label repair failed for ticket");
      }
    }
  }

  /** Resumes waiting tickets that the current assignee has answered, while slots are free. */
  private async resume(): Promise<void> {
    const { services } = this;
    for (const ticket of await services.tickets.listByState("WAITING")) {
      if (!ticket.questionAt) continue;
      const issue = await services.jira.getIssue(ticket.key);
      const comments = await services.jira.listComments(ticket.key);
      const own = await services.tickets.serviceCommentIds(ticket.key);
      if (!checkReplies(comments, ticket.questionAt, issue.assigneeAccountId, own).assigneeReplied) continue;
      const result = await services.tickets.resume(ticket.key, this.limits);
      if (result.resumed) this.pipeline.start(ticket.key, "resume");
      else if (result.reason === "no_slot" || result.reason === "no_budget") return;
    }
  }

  /** Claims eligible tickets while slots are free. A ticket that is not claimed is left untouched in Jira. */
  private async claim(): Promise<void> {
    const { services } = this;
    const unsynced = new Set((await services.tickets.listUnsynced("PR_OPEN", "FAILED", "CANCELLED")).map((ticket) => ticket.key));
    for (const issue of await services.jira.search(services.config.jira.jql)) {
      if (!isEligible(issue, services.config.jira.triggerLabel) || unsynced.has(issue.key)) continue;
      const result = await services.tickets.claim(issue.key, branchFor(services.config, issue.key), this.limits, issue.summary);
      if (result.claimed) this.pipeline.start(issue.key, result.kind);
      else if (result.reason === "no_slot" || result.reason === "no_budget") return;
    }
  }

  /** Polls now and then on the configured interval, never overlapping two polls. */
  start(): void {
    const loop = (): void => {
      if (this.stopped) return;
      this.running = this.tick().finally(() => {
        if (!this.stopped) this.timer = setTimeout(loop, this.services.config.limits.pollIntervalMs);
      });
    };
    loop();
  }

  /** Stops polling and waits for a poll in progress to end. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running.catch(() => undefined);
  }
}
