import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Queryable } from "../src/dashboard/queries.js";
import { ACCESS_REFUSED, createDashboardServer, DATABASE_UNREACHABLE, STRUCTURE_MISSING } from "../src/dashboard/server.js";
import { TicketStore } from "../src/db/ticketStore.js";
import { testDatabase } from "./helpers/db.js";

const settings = { jiraBaseUrl: "https://example.atlassian.net", monthlyCostCapUsd: 200, ticketCostCapUsd: 10, budgetTimeZone: "UTC" };
const limits = { concurrency: 10, monthlyCostCapUsd: 200, budgetTimeZone: "UTC" };

let db: Awaited<ReturnType<typeof testDatabase>>;
let tickets: TicketStore;
const servers: Server[] = [];
const logged: Array<{ fields: Record<string, unknown>; message: string }> = [];
const log = {
  info: () => undefined,
  warn: () => undefined,
  error: (fields: Record<string, unknown>, message: string) => void logged.push({ fields, message }),
};

beforeAll(async () => {
  db = await testDatabase();
  tickets = new TicketStore(db.pool);
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  logged.length = 0;
  await db.pool.query("TRUNCATE runs, tickets, service_comments RESTART IDENTITY CASCADE");
});
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** Starts a dashboard on a free port and returns its address. */
async function start(pool: Queryable = db.pool, reuseMs = 0): Promise<string> {
  const server = createDashboardServer({ pool, settings, log, reuseMs });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A pool that counts statements and can be pointed at another pool, or made to fail. */
function switchable(initial: Queryable): { pool: Queryable; use: (next: Queryable) => void; statements: () => number } {
  let current = initial;
  let count = 0;
  const pool = {
    query: (...args: unknown[]) => {
      count++;
      return (current.query as (...a: unknown[]) => unknown)(...args);
    },
  } as unknown as Queryable;
  return { pool, use: (next) => (current = next), statements: () => count };
}

describe("dashboard server", () => {
  it("serves the page without credentials, with headers that allow nothing but inline styles", async () => {
    await tickets.claim("T-1", "ai/T-1", limits, "Add retry to order sync");
    const base = await start();
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("www-authenticate")).toBeNull();
    const html = await res.text();
    expect(html).toContain("Add retry to order sync");
    expect(html).toContain(">Working<");
    expect(html).toContain("https://example.atlassian.net/browse/T-1");
  });

  it("answers HEAD with the headers and no body", async () => {
    const base = await start();
    const res = await fetch(`${base}/`, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(Number(res.headers.get("content-length"))).toBeGreaterThan(1000);
    expect(await res.text()).toBe("");
  });

  it("filters by state and falls back to everything for an unknown state", async () => {
    await tickets.claim("T-1", "ai/T-1", limits, "Still working");
    await tickets.claim("T-2", "ai/T-2", limits, "Went wrong");
    await tickets.toFailed("T-2", "The agent run failed: boom\nsecond line with detail");
    const base = await start();
    const failed = await (await fetch(`${base}/?state=failed`)).text();
    expect(failed).toContain("Went wrong");
    expect(failed).toContain("The agent run failed: boom");
    expect(failed).not.toContain("second line with detail");
    expect(failed).not.toContain("Still working");
    expect(failed).toContain("Working<b>1</b>");
    const unknown = await fetch(`${base}/?state=nonsense`);
    expect(unknown.status).toBe(200);
    const all = await unknown.text();
    expect(all).toContain("Went wrong");
    expect(all).toContain("Still working");
  });

  it("refuses every method but GET and HEAD, and changes nothing", async () => {
    await tickets.claim("T-1", "ai/T-1", limits, "Title");
    const before = await db.pool.query("SELECT * FROM tickets");
    const counting = switchable(db.pool);
    const base = await start(counting.pool);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const res = await fetch(`${base}/`, { method, ...(method === "OPTIONS" ? {} : { body: "state=CANCELLED" }) });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow"), method).toBe("GET, HEAD");
      await res.text();
    }
    // Refused before any statement was sent.
    expect(counting.statements()).toBe(0);
    expect((await db.pool.query("SELECT * FROM tickets")).rows).toEqual(before.rows);
  });

  it("has no other page", async () => {
    const base = await start();
    for (const path of ["/api/status", "/tickets/T-1", "/index.html", "/..%2f", "//", "//evil.example/", "/%"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(404);
      await res.text();
    }
  });

  it("reuses a snapshot for a short while and reads again after that", async () => {
    const counting = switchable(db.pool);
    const base = await start(counting.pool, 60_000);
    await (await fetch(`${base}/`)).text();
    const once = counting.statements();
    expect(once).toBeGreaterThan(0);
    await Promise.all(Array.from({ length: 20 }, async () => (await fetch(`${base}/`)).text()));
    expect(counting.statements()).toBe(once);
    // Another filter is another snapshot.
    await (await fetch(`${base}/?state=failed`)).text();
    expect(counting.statements()).toBe(once * 2);

    const fresh = switchable(db.pool);
    const uncached = await start(fresh.pool, 0);
    await (await fetch(`${uncached}/`)).text();
    await (await fetch(`${uncached}/`)).text();
    expect(fresh.statements()).toBe(once * 2);
  });

  it("shows a state change on the next read", async () => {
    await tickets.claim("T-1", "ai/T-1", limits, "Title");
    const base = await start();
    expect(await (await fetch(`${base}/`)).text()).toContain("Working<b>1</b>");
    await tickets.toPrOpen("T-1", "https://ado.example.com/pr/7", new Date());
    const after = await (await fetch(`${base}/`)).text();
    expect(after).toContain("Pull request open<b>1</b>");
    expect(after).toContain('href="https://ado.example.com/pr/7"');
  });

  it("answers 503 without connection details when the database is unreachable, and recovers", async () => {
    // Nothing listens on this port.
    const dead = new pg.Pool({ connectionString: "postgres://dash:topsecret@127.0.0.1:1/nowhere", connectionTimeoutMillis: 2000 });
    const source = switchable(dead);
    try {
      const base = await start(source.pool);
      const res = await fetch(`${base}/`);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("30");
      const html = await res.text();
      expect(html).toContain(DATABASE_UNREACHABLE);
      expect(html).not.toMatch(/topsecret|127\.0\.0\.1|ECONNREFUSED|nowhere|dash:/);
      // The cause is in the log, for whoever runs the dashboard.
      expect(logged.at(-1)?.message).toBe("could not read the dashboard's data");
      expect(JSON.stringify(logged)).not.toContain("topsecret");

      // Still answering, and the failure was not kept.
      expect((await fetch(`${base}/`)).status).toBe(503);
      source.use(db.pool);
      const back = await fetch(`${base}/`);
      expect(back.status).toBe(200);
      expect(await back.text()).toContain("has not picked up any ticket yet");
    } finally {
      await dead.end();
    }
  });

  it("says the service must be started first when the title column is missing", async () => {
    const old = await testDatabase();
    try {
      await old.pool.query("ALTER TABLE tickets DROP COLUMN summary");
      const base = await start(old.pool);
      const res = await fetch(`${base}/`);
      expect(res.status).toBe(503);
      const html = await res.text();
      expect(html).toContain(STRUCTURE_MISSING);
      expect(html).not.toContain("summary");
    } finally {
      await old.drop();
    }
  });

  it("says the same for a database without the tables, and names a refused role", async () => {
    const failing = (code: string): Queryable => ({ query: () => Promise.reject(Object.assign(new Error(`relation "tickets" detail`), { code })) }) as unknown as Queryable;
    const missing = await (await fetch(`${await start(failing("42P01"))}/`)).text();
    expect(missing).toContain(STRUCTURE_MISSING);
    expect(missing).not.toContain("relation");
    const refused = await fetch(`${await start(failing("42501"))}/`);
    expect(refused.status).toBe(503);
    expect(await refused.text()).toContain(ACCESS_REFUSED);
  });
});
