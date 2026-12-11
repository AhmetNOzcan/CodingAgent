import { pathToFileURL } from "node:url";
import { pino } from "pino";
import { ConfigError, loadConfig } from "./config.js";
import { startService } from "./service.js";

export const SERVICE_NAME = "jira-coding-agent";

async function main(): Promise<void> {
  const log = pino({ name: SERVICE_NAME, level: process.env.LOG_LEVEL ?? "info" });
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      // Names of the settings only; values are never printed.
      console.error(err.message);
      process.exit(2);
    }
    throw err;
  }
  const service = await startService(config, log);

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "stopping; running tickets stay claimed and continue on the next start");
    service.stop().then(
      () => process.exit(0),
      (err: unknown) => {
        log.error({ error: err instanceof Error ? err.message : String(err) }, "stop failed");
        process.exit(1);
      },
    );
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
