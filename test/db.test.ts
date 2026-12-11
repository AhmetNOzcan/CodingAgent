import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrations.js";
import { RunStore } from "../src/db/runStore.js";
import { TicketStore, type Limits } from "../src/db/ticketStore.js";
import { testDatabase } from "./helpers/db.js";

const limits: Limits = { concurrency: 1, monthlyCostCapUsd: 200, budgetTimeZone: "UTC" };

let db: Awaited<ReturnType<typeof testDatabase>>;
let pool: pg.Pool;
let tickets: TicketStore;
let runs: RunStore;

beforeAll(async () => {
  db = await testDatabase();
  pool = db.pool;
  tickets = new TicketStore(pool);
  runs = new RunStore(pool);
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await pool.query("TRUNCATE runs, tickets, service_comments RESTART IDENTITY CASCADE");
});

describe("migrations", () => {
  it("applied to an empty database and are idempotent", async () => {
    // testDatabase() already migrated the fresh schema once.
    expect(await migrate(pool)).toEqual([]);
    expect(await migrate(pool)).toEqual([]);
    const tables = await pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name",
      [db.schema],
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(["runs", "schema_migrations", "service_comments", "tickets"]);
  });

  it("tolerates two instances migrating at once", async () => {
    const other = await testDatabase();
    try {
      await Promise.all([migrate(other.pool), migrate(other.pool), migrate(other.pool)]);
      const count = await other.pool.query<{ n: string }>("SELECT count(*) AS n FROM schema_migrations");
      expect(Number(count.rows[0]?.n)).toBe(2);
    } finally {
      await other.drop();
    }
  });

  it("adds the title column to a fresh database and to one that stopped at 001_init", async () => {
    const column = (p: pg.Pool, schema: string) =>
      p.query("SELECT is_nullable, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'tickets' AND column_name = 'summary'", [schema]);
    expect((await column(pool, db.schema)).rows).toEqual([{ is_nullable: "YES", data_type: "text" }]);

    const old = await testDatabase();
    try {
      // Put the schema back to where 001_init left it, with a ticket in it.
      await old.pool.query("ALTER TABLE tickets DROP COLUMN summary");
      await old.pool.query("DELETE FROM schema_migrations WHERE id = '002_ticket_summary'");
      await old.pool.query("INSERT INTO tickets (key, state, branch) VALUES ('T-OLD', 'PR_OPEN', 'ai/T-OLD')");
      expect(await migrate(old.pool)).toEqual(["002_ticket_summary"]);
      expect((await column(old.pool, old.schema)).rows).toEqual([{ is_nullable: "YES", data_type: "text" }]);
      expect((await new TicketStore(old.pool).get("T-OLD"))?.summary).toBeNull();
    } finally {
      await old.drop();
    }
  });
});

describe("claiming", () => {
  it("records the title on a new claim and replaces it on a re-claim", async () => {
    const first = await tickets.claim("T-1", "ai/T-1", limits, "Add retry to order sync");
    expect(first).toMatchObject({ claimed: true, ticket: { summary: "Add retry to order sync" } });
    await tickets.toFailed("T-1", "boom");
    const again = await tickets.claim("T-1", "ai/T-1", limits, "Add retry and backoff to order sync");
    expect(again).toMatchObject({ claimed: true, kind: "retry", ticket: { summary: "Add retry and backoff to order sync" } });
    expect((await tickets.get("T-1"))?.summary).toBe("Add retry and backoff to order sync");
  });

  it("claims a new ticket as WORKING", async () => {
    const result = await tickets.claim("T-1", "ai/T-1", limits);
    expect(result).toMatchObject({ claimed: true, kind: "new", ticket: { key: "T-1", state: "WORKING", branch: "ai/T-1", labelSynced: false, costUsd: 0 } });
  });

  it("gives one winner when the same ticket is claimed concurrently", async () => {
    const wide = { ...limits, concurrency: 10 };
    const results = await Promise.all(Array.from({ length: 8 }, () => tickets.claim("T-1", "ai/T-1", wide)));
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
    expect(results.filter((r) => !r.claimed).every((r) => !r.claimed && r.reason === "already_active")).toBe(true);
  });

  it("never exceeds the concurrency limit under concurrent claims", async () => {
    const three = { ...limits, concurrency: 3 };
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => tickets.claim(`T-${i}`, `ai/T-${i}`, three)));
    expect(results.filter((r) => r.claimed)).toHaveLength(3);
    expect(results.filter((r) => !r.claimed && r.reason === "no_slot")).toHaveLength(7);
    expect(await tickets.listByState("WORKING")).toHaveLength(3);
  });

  it("does not count waiting tickets against the limit", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    expect((await tickets.claim("T-2", "ai/T-2", limits)).claimed).toBe(false);
    await tickets.toWaiting("T-1", "c-1", new Date());
    expect((await tickets.claim("T-2", "ai/T-2", limits)).claimed).toBe(true);
  });

  it("refuses to claim when the month's spend has reached the cap", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    const run = await runs.create("T-1");
    await runs.finish(run.id, "finished", 200, []);
    await tickets.toPrOpen("T-1", "https://pr/1", new Date());
    expect(await tickets.claim("T-2", "ai/T-2", limits)).toEqual({ claimed: false, reason: "no_budget" });
    expect(await tickets.get("T-2")).toBeNull();
    // Raising the cap lets work continue.
    expect((await tickets.claim("T-2", "ai/T-2", { ...limits, monthlyCostCapUsd: 250 })).claimed).toBe(true);
  });

  it("does not count a run from the previous month", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    const run = await runs.create("T-1");
    await runs.finish(run.id, "finished", 500, []);
    await tickets.toPrOpen("T-1", "https://pr/1", new Date());
    await pool.query("UPDATE runs SET started_at = date_trunc('month', now()) - interval '1 second' WHERE id = $1", [run.id]);
    expect(await tickets.monthlySpend("UTC")).toBe(0);
    expect((await tickets.claim("T-2", "ai/T-2", limits)).claimed).toBe(true);
  });

  it("counts the month in the configured time zone", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    const run = await runs.create("T-1");
    await runs.setCost(run.id, 7);
    // 30 minutes before the month began in UTC: already this month in a zone ahead of UTC, last month in UTC.
    await pool.query("UPDATE runs SET started_at = date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '30 minutes' WHERE id = $1", [run.id]);
    expect(await tickets.monthlySpend("UTC")).toBe(0);
    expect(await tickets.monthlySpend("Pacific/Kiritimati")).toBe(7);
  });

  it("counts the cost of a run still in progress", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    const run = await runs.create("T-1");
    await runs.setCost(run.id, 12.5);
    expect(await tickets.monthlySpend("UTC")).toBe(12.5);
  });
});

describe("re-claiming", () => {
  it("retry after failure resets the budget and drops the session", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    await tickets.setSession("T-1", "session-a");
    await tickets.addCost("T-1", 4);
    await tickets.useFixRound("T-1");
    await tickets.toFailed("T-1", "cost cap");
    const again = await tickets.claim("T-1", "ai/T-1", limits);
    expect(again).toMatchObject({ claimed: true, kind: "retry", ticket: { state: "WORKING", costUsd: 0, fixRoundsUsed: 0, sessionId: null, failureReason: null } });
  });

  it("re-queue after a pull request resets the budget and keeps the session", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    await tickets.setSession("T-1", "session-a");
    await tickets.setSessionCost("T-1", 3);
    await tickets.addCost("T-1", 3);
    await tickets.toPrOpen("T-1", "https://pr/1", new Date());
    const again = await tickets.claim("T-1", "ai/T-1", limits);
    expect(again).toMatchObject({ claimed: true, kind: "requeue", ticket: { costUsd: 0, sessionId: "session-a", sessionCostUsd: 3, prUrl: "https://pr/1" } });
  });

  it("a cancelled ticket can be claimed again with a new session", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    await tickets.setSession("T-1", "session-a");
    await tickets.toCancelled("T-1");
    expect(await tickets.claim("T-1", "ai/T-1", limits)).toMatchObject({ claimed: true, kind: "reclaim", ticket: { sessionId: null } });
  });
});

describe("resuming", () => {
  it("resumes a waiting ticket and keeps its cost, session, and question", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    await tickets.setSession("T-1", "session-a");
    await tickets.addCost("T-1", 2.5);
    const asked = new Date("2026-12-01T10:00:00Z");
    await tickets.toWaiting("T-1", "c-9", asked);
    const result = await tickets.resume("T-1", limits);
    expect(result).toMatchObject({ resumed: true, ticket: { state: "WORKING", costUsd: 2.5, sessionId: "session-a", questionCommentId: "c-9", questionAt: asked, labelSynced: false } });
  });

  it("does not resume without a free slot, without budget, or when not waiting", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    await tickets.toWaiting("T-1", "c-1", new Date());
    await tickets.claim("T-2", "ai/T-2", limits);
    expect(await tickets.resume("T-1", limits)).toEqual({ resumed: false, reason: "no_slot" });
    expect(await tickets.resume("T-2", limits)).toEqual({ resumed: false, reason: "not_waiting" });

    const run = await runs.create("T-2");
    await runs.finish(run.id, "finished", 200, []);
    await tickets.toPrOpen("T-2", "https://pr/2", new Date());
    expect(await tickets.resume("T-1", limits)).toEqual({ resumed: false, reason: "no_budget" });
    expect((await tickets.get("T-1"))?.state).toBe("WAITING");
  });
});

describe("state transitions and fields", () => {
  it("only moves from the expected states", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    await tickets.toPrOpen("T-1", "https://pr/1", new Date());
    expect(await tickets.toWaiting("T-1", "c", new Date())).toBeNull();
    expect(await tickets.toFailed("T-1", "late")).toBeNull();
    expect(await tickets.toCancelled("T-1")).toBeNull();
    expect((await tickets.get("T-1"))?.state).toBe("PR_OPEN");
  });

  it("tracks label sync across a transition", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    expect((await tickets.markLabelSynced("T-1"))?.labelSynced).toBe(true);
    expect((await tickets.toFailed("T-1", "boom"))?.labelSynced).toBe(false);
  });

  it("accumulates cost and resets the session cost when the session changes", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    await tickets.addCost("T-1", 1.25);
    expect((await tickets.addCost("T-1", 0.5))?.costUsd).toBe(1.75);
    await tickets.setSession("T-1", "session-a");
    await tickets.setSessionCost("T-1", 1.75);
    expect((await tickets.setSession("T-1", "session-a"))?.sessionCostUsd).toBe(1.75);
    expect((await tickets.setSession("T-1", "session-b"))?.sessionCostUsd).toBe(0);
    expect(await tickets.clearSession("T-1")).toMatchObject({ sessionId: null, sessionCostUsd: 0 });
  });

  it("remembers the service's own comments per ticket", async () => {
    await tickets.recordServiceComment("T-1", "100");
    await tickets.recordServiceComment("T-1", "100");
    await tickets.recordServiceComment("T-1", "101");
    await tickets.recordServiceComment("T-2", "200");
    expect(await tickets.serviceCommentIds("T-1")).toEqual(new Set(["100", "101"]));
  });
});

describe("run store", () => {
  it("reads back a stored transcript, outcome, cost, and duration by ticket key", async () => {
    await tickets.claim("T-1", "ai/T-1", limits);
    const first = await runs.create("T-1");
    const transcript = [{ type: "system", subtype: "init" }, { type: "result", subtype: "success", note: "it's done" }];
    await runs.finish(first.id, "question", 0.42, transcript);
    const second = await runs.create("T-1");
    expect(await runs.listUnfinished()).toMatchObject([{ id: second.id }]);
    await runs.finish(second.id, "finished", 1.1, []);

    const stored = await runs.listForTicket("T-1");
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({ outcome: "question", costUsd: 0.42, transcript });
    expect(stored[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(stored[1]).toMatchObject({ outcome: "finished", costUsd: 1.1, transcript: [] });
    expect(await runs.listUnfinished()).toEqual([]);
  });
});
