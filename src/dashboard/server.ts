import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { TicketState } from "../db/ticketStore.js";
import type { Logger } from "../pipeline/services.js";
import { readSnapshot, type Queryable, type Snapshot } from "./queries.js";
import { parseStateParam, renderErrorPage, renderPage, type PageSettings } from "./render.js";

export interface DashboardServerOptions {
  pool: Queryable;
  settings: PageSettings;
  log: Logger;
  /** How long a snapshot is reused, so reloading clients cannot load the database. */
  reuseMs?: number;
}

/** Sentences for the error page. The error itself goes to the log only. */
export const DATABASE_UNREACHABLE = "The database cannot be reached.";
export const STRUCTURE_MISSING = "The database does not have the structure the dashboard needs yet. Start the upgraded service first; it creates it.";
export const ACCESS_REFUSED = "The database refused to answer the dashboard. Check what the database role of the dashboard is allowed to read.";

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function errorSentence(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  // undefined_table, undefined_column: the service's migrations have not run this far.
  if (code === "42P01" || code === "42703") return STRUCTURE_MISSING;
  // insufficient_privilege
  if (code === "42501") return ACCESS_REFUSED;
  return DATABASE_UNREACHABLE;
}

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // Inline styles and nothing else: no script, no image, no frame, no form target.
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/**
 * The dashboard's HTTP server: one page, read requests only. It changes
 * nothing anywhere; every request ends in a query or in a fixed answer.
 */
export function createDashboardServer(options: DashboardServerOptions): Server {
  const { pool, settings, log } = options;
  const reuseMs = options.reuseMs ?? 5000;
  const recent = new Map<TicketState | null, { at: number; snapshot: Promise<Snapshot> }>();

  function snapshotFor(filter: TicketState | null): Promise<Snapshot> {
    const held = recent.get(filter);
    if (held && Date.now() - held.at < reuseMs) return held.snapshot;
    const entry = { at: Date.now(), snapshot: readSnapshot(pool, settings.budgetTimeZone, filter) };
    recent.set(filter, entry);
    // A failed read is not kept: the next request tries again.
    entry.snapshot.catch(() => {
      if (recent.get(filter) === entry) recent.delete(filter);
    });
    return entry.snapshot;
  }

  function send(req: IncomingMessage, res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}): void {
    res.writeHead(status, { ...HEADERS, ...extra, "content-length": Buffer.byteLength(body) });
    res.end(req.method === "HEAD" ? undefined : body);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      req.resume();
      return send(req, res, 405, renderErrorPage("This address only answers read requests."), { allow: "GET, HEAD" });
    }
    // Only the path and query of the request line are used; anything that does not parse as one is not a page.
    const url = URL.parse(`http://dashboard.invalid${req.url ?? "/"}`);
    if (url === null || url.pathname !== "/") return send(req, res, 404, renderErrorPage("There is no such page. The dashboard is at /."));
    try {
      const snapshot = await snapshotFor(parseStateParam(url.searchParams.get("state")));
      send(req, res, 200, renderPage(snapshot, settings));
    } catch (err) {
      log.error({ error: errorText(err), code: (err as { code?: unknown } | null)?.code }, "could not read the dashboard's data");
      send(req, res, 503, renderErrorPage(errorSentence(err)), { "retry-after": "30" });
    }
  }

  return createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      log.error({ error: errorText(err) }, "request failed");
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("Internal error");
    });
  });
}
