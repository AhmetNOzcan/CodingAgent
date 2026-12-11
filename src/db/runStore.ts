import type { Pool } from "pg";

/** How a single agent run ended. */
export type RunOutcome = "finished" | "question" | "not_doable" | "stopped" | "error";

export interface Run {
  id: number;
  ticketKey: string;
  startedAt: Date;
  endedAt: Date | null;
  outcome: RunOutcome | null;
  costUsd: number;
  durationMs: number | null;
  transcript: unknown[] | null;
}

interface Row {
  id: string;
  ticket_key: string;
  started_at: Date;
  ended_at: Date | null;
  outcome: RunOutcome | null;
  cost_usd: string;
  transcript: unknown[] | null;
}

function toRun(row: Row): Run {
  return {
    id: Number(row.id),
    ticketKey: row.ticket_key,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    outcome: row.outcome,
    costUsd: Number(row.cost_usd),
    durationMs: row.ended_at ? row.ended_at.getTime() - row.started_at.getTime() : null,
    transcript: row.transcript,
  };
}

export class RunStore {
  constructor(private readonly pool: Pool) {}

  async create(ticketKey: string): Promise<Run> {
    const result = await this.pool.query<Row>("INSERT INTO runs (ticket_key) VALUES ($1) RETURNING *", [ticketKey]);
    return toRun(result.rows[0] as Row);
  }

  /** Updates the cost of a run in progress, so the monthly total reflects in-flight spend. */
  async setCost(id: number, costUsd: number): Promise<void> {
    await this.pool.query("UPDATE runs SET cost_usd = $2 WHERE id = $1", [id, costUsd]);
  }

  async finish(id: number, outcome: RunOutcome, costUsd: number, transcript: unknown[]): Promise<Run> {
    const result = await this.pool.query<Row>(
      "UPDATE runs SET ended_at = now(), outcome = $2, cost_usd = $3, transcript = $4::jsonb WHERE id = $1 RETURNING *",
      [id, outcome, costUsd, JSON.stringify(transcript)],
    );
    if (!result.rows[0]) throw new Error(`Run ${id} does not exist`);
    return toRun(result.rows[0]);
  }

  /** Every run of a ticket, oldest first, with transcripts. */
  async listForTicket(ticketKey: string): Promise<Run[]> {
    const result = await this.pool.query<Row>("SELECT * FROM runs WHERE ticket_key = $1 ORDER BY started_at, id", [ticketKey]);
    return result.rows.map(toRun);
  }

  /** Closes runs left open by a service that stopped mid-run, keeping the cost recorded so far. Returns how many. */
  async closeUnfinished(): Promise<number> {
    const result = await this.pool.query("UPDATE runs SET ended_at = now(), outcome = 'stopped' WHERE ended_at IS NULL");
    return result.rowCount ?? 0;
  }

  /** Runs that were in progress when the service stopped. */
  async listUnfinished(): Promise<Run[]> {
    const result = await this.pool.query<Row>("SELECT * FROM runs WHERE ended_at IS NULL ORDER BY started_at, id");
    return result.rows.map(toRun);
  }
}
