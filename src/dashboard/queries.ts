import pg from "pg";
import type { TicketState } from "../db/ticketStore.js";

export const TICKET_STATES: readonly TicketState[] = ["WORKING", "WAITING", "PR_OPEN", "FAILED", "CANCELLED"];

/** Most tickets one page lists. */
export const TICKET_LIMIT = 200;
/** Days of spend shown, today included. */
export const SPEND_DAYS = 30;

export interface DashboardTicket {
  key: string;
  /** Null for a ticket claimed before titles were recorded. */
  summary: string | null;
  state: TicketState;
  claimedAt: Date;
  updatedAt: Date;
  prUrl: string | null;
  failureReason: string | null;
  fixRoundsUsed: number;
  /** Spend since the ticket was last claimed; this is what the per-ticket cap applies to. */
  attemptCostUsd: number;
  /** Spend of every run of the ticket, a run in progress included. */
  totalCostUsd: number;
  runCount: number;
  /** Start of the run in progress, if there is one. */
  runStartedAt: Date | null;
}

export interface Snapshot {
  readAt: Date;
  /** The state the list is limited to, or null for all. */
  filter: TicketState | null;
  /** Most recently changed first, at most `TICKET_LIMIT`. */
  tickets: DashboardTicket[];
  /** Every state, whatever the filter and the limit. */
  counts: Record<TicketState, number>;
  monthSpendUsd: number;
  allTimeSpendUsd: number;
  /** One entry per day, oldest first, ending today, in the budget time zone. */
  days: Array<{ day: string; spendUsd: number }>;
}

/** What the snapshot needs from a connection pool. */
export type Queryable = Pick<pg.Pool, "query">;

/**
 * A pool for the dashboard: few connections, and no statement or connection
 * attempt may hold a request for long.
 */
export function createDashboardPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl, max: 4, statement_timeout: 5000, connectionTimeoutMillis: 5000 });
}

// Every query names its columns. `runs.transcript` is never selected, so a
// role without access to that column can run all of them.

const TICKETS_SQL = `
  SELECT t.key, t.summary, t.state, t.claimed_at, t.updated_at, t.pr_url, t.failure_reason, t.fix_rounds_used, t.cost_usd,
         COALESCE(r.total_cost_usd, 0) AS total_cost_usd,
         COALESCE(r.run_count, 0) AS run_count,
         r.run_started_at
  FROM tickets t
  LEFT JOIN (
    SELECT ticket_key,
           SUM(cost_usd) AS total_cost_usd,
           COUNT(*) AS run_count,
           MAX(started_at) FILTER (WHERE ended_at IS NULL) AS run_started_at
    FROM runs
    GROUP BY ticket_key
  ) r ON r.ticket_key = t.key
  WHERE ($1::text IS NULL OR t.state = $1)
  ORDER BY t.updated_at DESC, t.key
  LIMIT $2
`;

const COUNTS_SQL = "SELECT state, COUNT(*) AS n FROM tickets GROUP BY state";

// The month starts where the service's budget says it does (see MONTHLY_SPEND_SQL in the ticket store).
const SPEND_SQL = `
  SELECT COALESCE(SUM(cost_usd), 0) AS all_time,
         COALESCE(SUM(cost_usd) FILTER (WHERE started_at >= (date_trunc('month', now() AT TIME ZONE $1) AT TIME ZONE $1)), 0) AS month
  FROM runs
`;

// A run counts towards the day it started on. Days without runs come out as zero.
const DAYS_SQL = `
  SELECT to_char(d.day, 'YYYY-MM-DD') AS day, COALESCE(SUM(r.cost_usd), 0) AS spend
  FROM generate_series(
         date_trunc('day', now() AT TIME ZONE $1) - make_interval(days => $2 - 1),
         date_trunc('day', now() AT TIME ZONE $1),
         interval '1 day'
       ) AS d(day)
  LEFT JOIN runs r
    ON r.started_at >= (d.day AT TIME ZONE $1)
   AND r.started_at < ((d.day + interval '1 day') AT TIME ZONE $1)
  GROUP BY d.day
  ORDER BY d.day
`;

interface TicketRow {
  key: string;
  summary: string | null;
  state: TicketState;
  claimed_at: Date;
  updated_at: Date;
  pr_url: string | null;
  failure_reason: string | null;
  fix_rounds_used: number;
  cost_usd: string;
  total_cost_usd: string;
  run_count: string;
  run_started_at: Date | null;
}

/** Everything one page shows, read with four statements. */
export async function readSnapshot(pool: Queryable, budgetTimeZone: string, filter: TicketState | null = null): Promise<Snapshot> {
  const [tickets, counts, spend, days] = await Promise.all([
    pool.query<TicketRow>(TICKETS_SQL, [filter, TICKET_LIMIT]),
    pool.query<{ state: TicketState; n: string }>(COUNTS_SQL),
    pool.query<{ all_time: string; month: string }>(SPEND_SQL, [budgetTimeZone]),
    pool.query<{ day: string; spend: string }>(DAYS_SQL, [budgetTimeZone, SPEND_DAYS]),
  ]);
  const byState = Object.fromEntries(TICKET_STATES.map((state) => [state, 0])) as Record<TicketState, number>;
  for (const row of counts.rows) byState[row.state] = Number(row.n);
  return {
    readAt: new Date(),
    filter,
    tickets: tickets.rows.map((row) => ({
      key: row.key,
      summary: row.summary,
      state: row.state,
      claimedAt: row.claimed_at,
      updatedAt: row.updated_at,
      prUrl: row.pr_url,
      failureReason: row.failure_reason,
      fixRoundsUsed: row.fix_rounds_used,
      attemptCostUsd: Number(row.cost_usd),
      totalCostUsd: Number(row.total_cost_usd),
      runCount: Number(row.run_count),
      runStartedAt: row.run_started_at,
    })),
    counts: byState,
    monthSpendUsd: Number(spend.rows[0]?.month ?? 0),
    allTimeSpendUsd: Number(spend.rows[0]?.all_time ?? 0),
    days: days.rows.map((row) => ({ day: row.day, spendUsd: Number(row.spend) })),
  };
}
