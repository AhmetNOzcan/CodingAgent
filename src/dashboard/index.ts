import { pathToFileURL } from "node:url";
import { pino } from "pino";
import { createDashboardPool } from "./queries.js";
import { createDashboardServer } from "./server.js";
import { DashboardSettingsError, loadDashboardSettings } from "./settings.js";

export const DASHBOARD_NAME = "jira-coding-agent-dashboard";

async function main(): Promise<void> {
  const log = pino({ name: DASHBOARD_NAME, level: process.env.LOG_LEVEL ?? "info" });
  let settings;
  try {
    settings = loadDashboardSettings();
  } catch (err) {
    if (err instanceof DashboardSettingsError) {
      // Names of the settings only; values are never printed.
      console.error(err.message);
      process.exit(2);
    }
    throw err;
  }

  const pool = createDashboardPool(settings.databaseUrl);
  // A connection the database closed while idle must not end the process; the next request opens a new one.
  pool.on("error", (err) => log.warn({ error: err.message }, "idle database connection lost"));

  const server = createDashboardServer({ pool, settings, log });
  server.on("error", (err) => {
    log.error({ error: err.message }, "could not listen");
    process.exit(1);
  });
  server.listen(settings.port, settings.host, () => {
    log.info({ host: settings.host, port: settings.port, timeZone: settings.budgetTimeZone }, "dashboard listening");
  });

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "stopping");
    server.close(() => {
      pool.end().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
    // Browsers keep connections open between reloads; do not wait for them.
    server.closeAllConnections();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
