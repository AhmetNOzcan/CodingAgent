import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readSnapshot, SPEND_DAYS, TICKET_LIMIT } from "../src/dashboard/queries.js";
import { TEST_DATABASE_URL, testDatabase } from "./helpers/db.js";

let db: Awaited<ReturnType<typeof testDatabase>>;
let pool: pg.Pool;

beforeAll(async () => {
  db = await testDatabase();
  pool = db.pool;
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await pool.query("TRUNCATE runs, tickets, service_comments RESTART IDENTITY CASCADE");
});

async function ticket(key: string, state: string, over: { cost?: number; summary?: string | null; updatedAt?: string } = {}): Promise<void> {
  await pool.query("INSERT INTO tickets (key, state, branch, cost_usd, summary, updated_at) VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, now()))", [
    key,
    state,
    `ai/${key}`,
    over.cost ?? 0,
    over.summary ?? null,
    over.updatedAt ?? null,
  ]);
}

/** A run whose start is the SQL expression `startedAt`; it is still in progress unless `ended`. */
async function run(key: string, cost: number, startedAt = "now() - interval '10 minutes'", ended = true): Promise<void> {
  await pool.query(`INSERT INTO runs (ticket_key, started_at, ended_at, outcome, cost_usd) VALUES ($1, ${startedAt}, ${ended ? `${startedAt} + interval '5 minutes'` : "NULL"}, $2, $3)`, [
    key,
    ended ? "finished" : null,
    cost,
  ]);
}

describe("dashboard snapshot", () => {
  it("is empty but complete when nothing was picked up", async () => {
    const snapshot = await readSnapshot(pool, "UTC");
    expect(snapshot.tickets).toEqual([]);
    expect(snapshot.counts).toEqual({ WORKING: 0, WAITING: 0, PR_OPEN: 0, FAILED: 0, CANCELLED: 0 });
    expect(snapshot).toMatchObject({ monthSpendUsd: 0, allTimeSpendUsd: 0, filter: null });
    expect(snapshot.days).toHaveLength(SPEND_DAYS);
    expect(snapshot.days.every((day) => day.spendUsd === 0)).toBe(true);
  });

  it("totals a retried ticket over all its runs and keeps the current attempt apart", async () => {
    // Failed after $4, retried (which reset the ticket's own cost), $2 since.
    await ticket("T-1", "WORKING", { cost: 2, summary: "Add retry to order sync" });
    await run("T-1", 4, "now() - interval '2 hours'");
    await run("T-1", 2, "now() - interval '20 minutes'");
    const [row] = (await readSnapshot(pool, "UTC")).tickets;
    expect(row).toMatchObject({ key: "T-1", summary: "Add retry to order sync", state: "WORKING", totalCostUsd: 6, attemptCostUsd: 2, runCount: 2, runStartedAt: null });
  });

  it("includes a run in progress in the ticket's total and reports when it started", async () => {
    await ticket("T-1", "WORKING");
    await run("T-1", 0.5, "now() - interval '1 hour'");
    await run("T-1", 1.2, "now() - interval '18 minutes'", false);
    const snapshot = await readSnapshot(pool, "UTC");
    const [row] = snapshot.tickets;
    expect(row?.totalCostUsd).toBeCloseTo(1.7);
    expect(row?.runCount).toBe(2);
    const minutes = (snapshot.readAt.getTime() - (row?.runStartedAt?.getTime() ?? 0)) / 60_000;
    expect(minutes).toBeGreaterThan(17.9);
    expect(minutes).toBeLessThan(18.5);
    expect(snapshot.allTimeSpendUsd).toBeCloseTo(1.7);
  });

  it("shows a ticket without runs or title", async () => {
    await ticket("T-1", "CANCELLED");
    expect((await readSnapshot(pool, "UTC")).tickets[0]).toMatchObject({ summary: null, totalCostUsd: 0, runCount: 0, runStartedAt: null, prUrl: null });
  });

  it("gives every one of the last 30 days, with zero for days without runs", async () => {
    await ticket("T-1", "PR_OPEN");
    await run("T-1", 3, "date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '3 days' + interval '1 hour'");
    await run("T-1", 1, "date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '3 days' + interval '2 hours'");
    await run("T-1", 7, "now() - interval '45 days'");
    const snapshot = await readSnapshot(pool, "UTC");
    const today = (await pool.query<{ day: string }>("SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day")).rows[0]?.day;
    expect(snapshot.days).toHaveLength(30);
    expect(snapshot.days.at(-1)?.day).toBe(today);
    expect(snapshot.days.map((day) => day.spendUsd)).toEqual([...Array(26).fill(0), 4, 0, 0, 0]);
    // The old run is outside the 30 days but still part of the total.
    expect(snapshot.allTimeSpendUsd).toBe(11);
  });

  it("starts days and the month in the budget time zone", async () => {
    // Kiritimati is 14 hours ahead of UTC, so its month and its days start 14 hours earlier.
    const zone = "Pacific/Kiritimati";
    const monthStart = `(date_trunc('month', now() AT TIME ZONE '${zone}') AT TIME ZONE '${zone}')`;
    const dayStart = `(date_trunc('day', now() AT TIME ZONE '${zone}') AT TIME ZONE '${zone}')`;
    await ticket("T-1", "PR_OPEN");
    await run("T-1", 1, `${monthStart} - interval '1 minute'`);
    await run("T-1", 2, `${monthStart} + interval '1 minute'`);
    const inZone = await readSnapshot(pool, zone);
    expect(inZone.monthSpendUsd).toBe(2);
    // One minute into the Kiritimati month is still the previous month in UTC.
    const utcMonthStart = "(date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')";
    const sameMonthInUtc = (await pool.query<{ same: boolean }>(`SELECT ${monthStart} + interval '1 minute' >= ${utcMonthStart} AS same`)).rows[0]?.same;
    expect(sameMonthInUtc).toBe(false);

    await pool.query("TRUNCATE runs RESTART IDENTITY");
    await run("T-1", 5, `${dayStart} - interval '1 minute'`);
    await run("T-1", 8, `${dayStart} + interval '1 minute'`);
    const days = (await readSnapshot(pool, zone)).days;
    expect(days.at(-1)?.spendUsd).toBe(8);
    expect(days.at(-2)?.spendUsd).toBe(5);
    const today = (await pool.query<{ day: string }>(`SELECT to_char(now() AT TIME ZONE '${zone}', 'YYYY-MM-DD') AS day`)).rows[0]?.day;
    expect(days.at(-1)?.day).toBe(today);
  });

  it("agrees with the service's own month figure", async () => {
    await ticket("T-1", "PR_OPEN");
    await run("T-1", 1.25, "now() - interval '1 minute'");
    await run("T-1", 9, "now() - interval '70 days'");
    const { TicketStore } = await import("../src/db/ticketStore.js");
    for (const zone of ["UTC", "Europe/Istanbul", "America/Los_Angeles"]) {
      expect((await readSnapshot(pool, zone)).monthSpendUsd).toBe(await new TicketStore(pool).monthlySpend(zone));
    }
  });

  it("limits the list to one state without changing the counts", async () => {
    await ticket("T-1", "WORKING");
    await ticket("T-2", "FAILED");
    await ticket("T-3", "FAILED");
    await ticket("T-4", "PR_OPEN");
    const failed = await readSnapshot(pool, "UTC", "FAILED");
    expect(failed.filter).toBe("FAILED");
    expect(failed.tickets.map((t) => t.key).sort()).toEqual(["T-2", "T-3"]);
    expect(failed.counts).toEqual({ WORKING: 1, WAITING: 0, PR_OPEN: 1, FAILED: 2, CANCELLED: 0 });
    expect((await readSnapshot(pool, "UTC")).tickets).toHaveLength(4);
    expect((await readSnapshot(pool, "UTC", "WAITING")).tickets).toEqual([]);
  });

  it("lists the most recently changed tickets first and stops at the limit", async () => {
    await pool.query(
      "INSERT INTO tickets (key, state, branch, updated_at) SELECT 'T-' || n, CASE WHEN n % 5 = 0 THEN 'FAILED' ELSE 'PR_OPEN' END, 'ai/T-' || n, now() - make_interval(mins => n) FROM generate_series(1, $1) AS n",
      [TICKET_LIMIT + 5],
    );
    const snapshot = await readSnapshot(pool, "UTC");
    expect(snapshot.tickets).toHaveLength(TICKET_LIMIT);
    expect(snapshot.tickets.slice(0, 3).map((t) => t.key)).toEqual(["T-1", "T-2", "T-3"]);
    expect(snapshot.tickets.at(-1)?.key).toBe(`T-${TICKET_LIMIT}`);
    // The counts cover the tickets that were left out too.
    expect(snapshot.counts.FAILED + snapshot.counts.PR_OPEN).toBe(TICKET_LIMIT + 5);
    // The filter is applied before the limit, so no failed ticket is lost to it.
    expect((await readSnapshot(pool, "UTC", "FAILED")).tickets).toHaveLength(snapshot.counts.FAILED);
  });
});

describe("dashboard snapshot under the read-only role", () => {
  const role = `dash_${randomBytes(6).toString("hex")}`;
  let restricted: pg.Pool;

  beforeAll(async () => {
    // The grants the README gives, for this test's schema.
    await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'dash'`);
    await pool.query(`GRANT USAGE ON SCHEMA ${db.schema} TO ${role}`);
    await pool.query(`GRANT SELECT ON ${db.schema}.tickets TO ${role}`);
    await pool.query(`GRANT SELECT (id, ticket_key, started_at, ended_at, outcome, cost_usd) ON ${db.schema}.runs TO ${role}`);
    const url = new URL(TEST_DATABASE_URL);
    url.username = role;
    url.password = "dash";
    restricted = new pg.Pool({ connectionString: url.toString(), max: 4, options: `-c search_path=${db.schema}` });
  });
  afterAll(async () => {
    await restricted.end();
    await pool.query(`DROP OWNED BY ${role}`);
    await pool.query(`DROP ROLE ${role}`);
  });

  const refused = async (sql: string): Promise<string | undefined> => {
    try {
      await restricted.query(sql);
    } catch (err) {
      return (err as { code?: string }).code;
    }
    return "allowed";
  };

  it("reads the whole snapshot", async () => {
    await ticket("T-1", "WORKING", { cost: 1.5, summary: "A title" });
    await run("T-1", 1.5, "now() - interval '5 minutes'", false);
    await pool.query("UPDATE runs SET transcript = '[{\"secret\": \"code\"}]'::jsonb");
    const snapshot = await readSnapshot(restricted, "Europe/Istanbul");
    expect(snapshot.tickets[0]).toMatchObject({ key: "T-1", summary: "A title", totalCostUsd: 1.5, runCount: 1 });
    expect(snapshot.monthSpendUsd).toBe(1.5);
    expect(snapshot.days).toHaveLength(SPEND_DAYS);
    expect(JSON.stringify(snapshot)).not.toContain("secret");
    expect((await readSnapshot(restricted, "UTC", "FAILED")).tickets).toEqual([]);
  });

  it("cannot read transcripts", async () => {
    const insufficientPrivilege = "42501";
    expect(await refused("SELECT transcript FROM runs")).toBe(insufficientPrivilege);
    expect(await refused("SELECT * FROM runs")).toBe(insufficientPrivilege);
    expect(await refused("SELECT comment_id FROM service_comments")).toBe(insufficientPrivilege);
  });

  it("cannot write", async () => {
    const insufficientPrivilege = "42501";
    await ticket("T-1", "FAILED");
    expect(await refused("UPDATE tickets SET state = 'WORKING' WHERE key = 'T-1'")).toBe(insufficientPrivilege);
    expect(await refused("INSERT INTO tickets (key, state, branch) VALUES ('T-9', 'WORKING', 'b')")).toBe(insufficientPrivilege);
    expect(await refused("DELETE FROM runs")).toBe(insufficientPrivilege);
    expect(await refused("UPDATE runs SET cost_usd = 0")).toBe(insufficientPrivilege);
    expect(await refused("TRUNCATE tickets CASCADE")).toBe(insufficientPrivilege);
  });
});
