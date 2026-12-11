import type { Config } from "../config.js";
import type { RunOutcome, RunStore } from "../db/runStore.js";
import type { Ticket, TicketStore } from "../db/ticketStore.js";
import type { AgentRunner, RunEnd, RunResult } from "./runner.js";

export interface TicketRunDeps {
  runner: Pick<AgentRunner, "run">;
  tickets: TicketStore;
  runs: RunStore;
  limits: Pick<Config["limits"], "ticketCostCapUsd" | "monthlyCostCapUsd" | "budgetTimeZone" | "runTimeoutMs">;
}

export interface TicketRunRequest {
  ticketKey: string;
  worktree: string;
  /** Prompt for the ticket's existing session, or for a first run when there is no session yet. */
  prompt: string;
  /** Builds the prompt for a replacement session when the stored one can no longer be resumed. */
  seedPrompt: () => Promise<string>;
  signal?: AbortSignal;
}

export interface TicketRunResult {
  end: RunEnd;
  costUsd: number;
  /** True when the stored session was gone and a seeded session replaced it. */
  seeded: boolean;
}

const OUTCOMES: Record<RunEnd["kind"], RunOutcome> = { finished: "finished", not_doable: "not_doable", question: "question", stopped: "stopped", error: "error" };

/** What a run may spend: the smaller of what is left of the ticket's cap and of the month's cap. */
export async function runBudget(deps: Pick<TicketRunDeps, "tickets" | "limits">, ticket: Pick<Ticket, "costUsd">): Promise<{ budgetUsd: number; budgetKind: "ticket" | "monthly" }> {
  const ticketLeft = deps.limits.ticketCostCapUsd - ticket.costUsd;
  const monthLeft = deps.limits.monthlyCostCapUsd - (await deps.tickets.monthlySpend(deps.limits.budgetTimeZone));
  return monthLeft < ticketLeft ? { budgetUsd: Math.max(0, monthLeft), budgetKind: "monthly" } : { budgetUsd: Math.max(0, ticketLeft), budgetKind: "ticket" };
}

/**
 * One agent run for a ticket, with everything that must be recorded around
 * it: the run row and its transcript, the session id as soon as it exists,
 * cost on the run while it is in progress and on the ticket when it ends, and
 * the seeded replacement when the stored session is gone.
 */
export async function runForTicket(deps: TicketRunDeps, request: TicketRunRequest): Promise<TicketRunResult> {
  const { tickets, runs, runner } = deps;
  const run = await runs.create(request.ticketKey);
  const transcript: unknown[] = [];
  let costUsd = 0;
  let seeded = false;
  let end: RunEnd = { kind: "error", message: "The run did not start", sessionMissing: false };

  // Cost updates are written in order and never fail the run.
  let writes: Promise<unknown> = Promise.resolve();
  let lastWritten = 0;
  const recordCost = (base: number) => (cost: number) => {
    if (base + cost - lastWritten < 0.01) return;
    lastWritten = base + cost;
    writes = writes.then(() => runs.setCost(run.id, base + cost)).catch(() => undefined);
  };

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ticket = await tickets.get(request.ticketKey);
      if (!ticket) throw new Error(`Ticket ${request.ticketKey} is not in the database`);
      const budget = await runBudget(deps, ticket);
      const result: RunResult = await runner.run({
        worktree: request.worktree,
        prompt: seeded ? await request.seedPrompt() : request.prompt,
        ...(ticket.sessionId ? { resumeSessionId: ticket.sessionId, sessionCostBeforeUsd: ticket.sessionCostUsd } : {}),
        ...budget,
        timeoutMs: deps.limits.runTimeoutMs,
        ...(request.signal ? { signal: request.signal } : {}),
        onSessionId: async (sessionId) => {
          await tickets.setSession(request.ticketKey, sessionId);
        },
        onCost: recordCost(costUsd),
      });
      transcript.push(...result.transcript);
      end = result.end;
      costUsd += result.costUsd;
      if (result.costUsd > 0) await tickets.addCost(request.ticketKey, result.costUsd);

      if (end.kind === "error" && end.sessionMissing && !seeded) {
        transcript.push({ type: "service", note: `Session ${ticket.sessionId} could not be resumed; starting a seeded session` });
        await tickets.clearSession(request.ticketKey);
        seeded = true;
        continue;
      }
      if (result.sessionId) {
        await tickets.setSession(request.ticketKey, result.sessionId);
        await tickets.setSessionCost(request.ticketKey, result.sessionCostUsd);
      }
      break;
    }
  } catch (err) {
    end = { kind: "error", message: err instanceof Error ? err.message : String(err), sessionMissing: false };
  }
  await writes;
  await runs.finish(run.id, OUTCOMES[end.kind], costUsd, transcript);
  return { end, costUsd, seeded };
}
