import type { Pool, PoolClient } from "pg";

export type TicketState = "WORKING" | "WAITING" | "PR_OPEN" | "FAILED" | "CANCELLED";

export interface Ticket {
  key: string;
  /** The ticket's title in Jira as of the last claim; null when it was claimed before titles were recorded. */
  summary: string | null;
  state: TicketState;
  labelSynced: boolean;
  branch: string;
  worktreePath: string | null;
  sessionId: string | null;
  sessionCostUsd: number;
  questionCommentId: string | null;
  questionAt: Date | null;
  prUrl: string | null;
  prCommentAt: Date | null;
  costUsd: number;
  fixRoundsUsed: number;
  failureReason: string | null;
  claimedAt: Date;
  updatedAt: Date;
}

export interface Limits {
  concurrency: number;
  monthlyCostCapUsd: number;
  budgetTimeZone: string;
}

/**
 * How a ticket came to be claimed:
 * - `new`: first time the service sees it
 * - `retry`: was FAILED and a human removed `ai-failed` (new session)
 * - `requeue`: had a pull request and a human removed `ai-pr-open` (session kept)
 * - `reclaim`: was cancelled and is eligible again (new session)
 */
export type ClaimKind = "new" | "retry" | "requeue" | "reclaim";

export type ClaimResult =
  | { claimed: true; kind: ClaimKind; ticket: Ticket }
  | { claimed: false; reason: "no_slot" | "no_budget" | "already_active" };

export type ResumeResult = { resumed: true; ticket: Ticket } | { resumed: false; reason: "no_slot" | "no_budget" | "not_waiting" };

/** Arbitrary constant: every transaction that takes a slot holds this lock, so the count and the budget cannot be raced. */
const SLOT_LOCK = 7_402_002;

interface Row {
  key: string;
  summary: string | null;
  state: TicketState;
  label_synced: boolean;
  branch: string;
  worktree_path: string | null;
  session_id: string | null;
  session_cost_usd: string;
  question_comment_id: string | null;
  question_at: Date | null;
  pr_url: string | null;
  pr_comment_at: Date | null;
  cost_usd: string;
  fix_rounds_used: number;
  failure_reason: string | null;
  claimed_at: Date;
  updated_at: Date;
}

function toTicket(row: Row): Ticket {
  return {
    key: row.key,
    summary: row.summary,
    state: row.state,
    labelSynced: row.label_synced,
    branch: row.branch,
    worktreePath: row.worktree_path,
    sessionId: row.session_id,
    sessionCostUsd: Number(row.session_cost_usd),
    questionCommentId: row.question_comment_id,
    questionAt: row.question_at,
    prUrl: row.pr_url,
    prCommentAt: row.pr_comment_at,
    costUsd: Number(row.cost_usd),
    fixRoundsUsed: row.fix_rounds_used,
    failureReason: row.failure_reason,
    claimedAt: row.claimed_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Spend of all runs started in the current calendar month of `timeZone`.
 * In-flight runs count with whatever cost has been recorded so far.
 */
const MONTHLY_SPEND_SQL = `
  SELECT COALESCE(SUM(cost_usd), 0) AS spend
  FROM runs
  WHERE started_at >= (date_trunc('month', now() AT TIME ZONE $1) AT TIME ZONE $1)
`;

export class TicketStore {
  constructor(private readonly pool: Pool) {}

  private async inSlotTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [SLOT_LOCK]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  /** Reason a new run may not start now, or null. Must be called while holding the slot lock. */
  private async blocked(client: PoolClient, limits: Limits): Promise<"no_slot" | "no_budget" | null> {
    const working = await client.query<{ n: string }>("SELECT count(*) AS n FROM tickets WHERE state = 'WORKING'");
    if (Number(working.rows[0]?.n) >= limits.concurrency) return "no_slot";
    const spend = await client.query<{ spend: string }>(MONTHLY_SPEND_SQL, [limits.budgetTimeZone]);
    if (Number(spend.rows[0]?.spend) >= limits.monthlyCostCapUsd) return "no_budget";
    return null;
  }

  /**
   * Claims an eligible ticket for work. Exactly one caller wins when several
   * race for the same ticket, and the concurrency limit and monthly budget are
   * checked in the same transaction. `summary` is the ticket's title in Jira
   * now; it replaces the recorded one on every claim.
   */
  async claim(key: string, branch: string, limits: Limits, summary: string | null = null): Promise<ClaimResult> {
    return this.inSlotTransaction(async (client) => {
      const existing = await client.query<Row>("SELECT * FROM tickets WHERE key = $1 FOR UPDATE", [key]);
      const current = existing.rows[0];
      if (current && (current.state === "WORKING" || current.state === "WAITING")) {
        return { claimed: false, reason: "already_active" };
      }
      const reason = await this.blocked(client, limits);
      if (reason) return { claimed: false, reason };

      if (!current) {
        const inserted = await client.query<Row>("INSERT INTO tickets (key, state, branch, summary) VALUES ($1, 'WORKING', $2, $3) RETURNING *", [key, branch, summary]);
        return { claimed: true, kind: "new", ticket: toTicket(inserted.rows[0] as Row) };
      }
      const kind: ClaimKind = current.state === "FAILED" ? "retry" : current.state === "PR_OPEN" ? "requeue" : "reclaim";
      // Only a re-queue continues the earlier agent session; a retry or reclaim starts fresh.
      const keepSession = kind === "requeue";
      const updated = await client.query<Row>(
        `UPDATE tickets SET
           state = 'WORKING', label_synced = false, branch = $2, worktree_path = NULL,
           summary = COALESCE($4, summary),
           session_id = CASE WHEN $3 THEN session_id ELSE NULL END,
           session_cost_usd = CASE WHEN $3 THEN session_cost_usd ELSE 0 END,
           question_comment_id = NULL, question_at = NULL,
           cost_usd = 0, fix_rounds_used = 0, failure_reason = NULL,
           claimed_at = now(), updated_at = now()
         WHERE key = $1 RETURNING *`,
        [key, branch, keepSession, summary],
      );
      return { claimed: true, kind, ticket: toTicket(updated.rows[0] as Row) };
    });
  }

  /** Moves an answered ticket from WAITING back to WORKING if a slot and budget are available. */
  async resume(key: string, limits: Limits): Promise<ResumeResult> {
    return this.inSlotTransaction(async (client) => {
      const existing = await client.query<Row>("SELECT * FROM tickets WHERE key = $1 FOR UPDATE", [key]);
      if (existing.rows[0]?.state !== "WAITING") return { resumed: false, reason: "not_waiting" };
      const reason = await this.blocked(client, limits);
      if (reason) return { resumed: false, reason };
      const updated = await client.query<Row>(
        "UPDATE tickets SET state = 'WORKING', label_synced = false, updated_at = now() WHERE key = $1 RETURNING *",
        [key],
      );
      return { resumed: true, ticket: toTicket(updated.rows[0] as Row) };
    });
  }

  private async update(key: string, assignments: string, params: unknown[], from?: TicketState[]): Promise<Ticket | null> {
    const guard = from ? ` AND state = ANY($${params.length + 2})` : "";
    const result = await this.pool.query<Row>(
      `UPDATE tickets SET ${assignments}, updated_at = now() WHERE key = $1${guard} RETURNING *`,
      from ? [key, ...params, from] : [key, ...params],
    );
    return result.rows[0] ? toTicket(result.rows[0]) : null;
  }

  /** WORKING -> WAITING. Frees the slot. Returns null if the ticket was not WORKING. */
  toWaiting(key: string, questionCommentId: string, questionAt: Date): Promise<Ticket | null> {
    return this.update(key, "state = 'WAITING', label_synced = false, question_comment_id = $2, question_at = $3", [questionCommentId, questionAt], ["WORKING"]);
  }

  /** WORKING -> PR_OPEN. */
  toPrOpen(key: string, prUrl: string, prCommentAt: Date): Promise<Ticket | null> {
    return this.update(key, "state = 'PR_OPEN', label_synced = false, pr_url = $2, pr_comment_at = $3, worktree_path = NULL", [prUrl, prCommentAt], ["WORKING"]);
  }

  /** WORKING or WAITING -> FAILED. */
  toFailed(key: string, reason: string): Promise<Ticket | null> {
    return this.update(key, "state = 'FAILED', label_synced = false, failure_reason = $2, worktree_path = NULL", [reason], ["WORKING", "WAITING"]);
  }

  /** WORKING or WAITING -> CANCELLED. The service removes its label, so there is nothing to sync afterwards. */
  toCancelled(key: string): Promise<Ticket | null> {
    return this.update(key, "state = 'CANCELLED', label_synced = false, worktree_path = NULL", [], ["WORKING", "WAITING"]);
  }

  markLabelSynced(key: string): Promise<Ticket | null> {
    return this.update(key, "label_synced = true", []);
  }

  setWorktree(key: string, worktreePath: string): Promise<Ticket | null> {
    return this.update(key, "worktree_path = $2", [worktreePath]);
  }

  /** Records the agent session as soon as its id is known, so a crash mid-run can resume it. */
  setSession(key: string, sessionId: string): Promise<Ticket | null> {
    return this.update(key, "session_cost_usd = CASE WHEN session_id IS DISTINCT FROM $2 THEN 0 ELSE session_cost_usd END, session_id = $2", [sessionId]);
  }

  /** Stores the session's last reported cumulative cost, used to turn the next result into a per-run figure. */
  setSessionCost(key: string, sessionCostUsd: number): Promise<Ticket | null> {
    return this.update(key, "session_cost_usd = $2", [sessionCostUsd]);
  }

  /** Forgets a session that can no longer be resumed. */
  clearSession(key: string): Promise<Ticket | null> {
    return this.update(key, "session_id = NULL, session_cost_usd = 0", []);
  }

  addCost(key: string, usd: number): Promise<Ticket | null> {
    return this.update(key, "cost_usd = cost_usd + $2", [usd]);
  }

  useFixRound(key: string): Promise<Ticket | null> {
    return this.update(key, "fix_rounds_used = fix_rounds_used + 1", []);
  }

  async get(key: string): Promise<Ticket | null> {
    const result = await this.pool.query<Row>("SELECT * FROM tickets WHERE key = $1", [key]);
    return result.rows[0] ? toTicket(result.rows[0]) : null;
  }

  async listByState(...states: TicketState[]): Promise<Ticket[]> {
    const result = await this.pool.query<Row>("SELECT * FROM tickets WHERE state = ANY($1) ORDER BY updated_at, key", [states]);
    return result.rows.map(toTicket);
  }

  /** Tickets whose Jira label has not been written since their last state change. */
  async listUnsynced(...states: TicketState[]): Promise<Ticket[]> {
    const result = await this.pool.query<Row>("SELECT * FROM tickets WHERE state = ANY($1) AND NOT label_synced ORDER BY updated_at, key", [states]);
    return result.rows.map(toTicket);
  }

  async monthlySpend(timeZone: string): Promise<number> {
    const result = await this.pool.query<{ spend: string }>(MONTHLY_SPEND_SQL, [timeZone]);
    return Number(result.rows[0]?.spend ?? 0);
  }

  /** Remembers a comment the service posted, so it is never mistaken for a human reply. */
  async recordServiceComment(key: string, commentId: string): Promise<void> {
    await this.pool.query("INSERT INTO service_comments (ticket_key, comment_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [key, commentId]);
  }

  async serviceCommentIds(key: string): Promise<Set<string>> {
    const result = await this.pool.query<{ comment_id: string }>("SELECT comment_id FROM service_comments WHERE ticket_key = $1", [key]);
    return new Set(result.rows.map((row) => row.comment_id));
  }
}
