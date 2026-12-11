import { join } from "node:path";
import pg from "pg";
import { AdoClient } from "./ado/client.js";
import { AgentRunner } from "./agent/runner.js";
import type { Config } from "./config.js";
import { migrate } from "./db/migrations.js";
import { RunStore } from "./db/runStore.js";
import { TicketStore } from "./db/ticketStore.js";
import { JiraClient } from "./jira/client.js";
import { createGate, gateEnvironment } from "./pipeline/gate.js";
import { Pipeline } from "./pipeline/pipeline.js";
import { Poller } from "./pipeline/poller.js";
import type { Logger, Services } from "./pipeline/services.js";
import { ProtectedPaths } from "./policy/protected.js";
import { Workspace } from "./workspace/workspace.js";

export interface Service {
  services: Services;
  pipeline: Pipeline;
  poller: Poller;
  /** Stops polling, stops running agents without failing their tickets, and closes the database. */
  stop: () => Promise<void>;
}

/**
 * Settings files in the service's directory that hold secrets: its own, and
 * the dashboard's. Hidden from everything the agent runs.
 */
export function serviceSecretFiles(serviceDir: string): string[] {
  return [join(serviceDir, ".env"), join(serviceDir, ".env.dashboard")];
}

/** Wires the real clients together from configuration. */
export function buildServices(config: Config, pool: pg.Pool, log: Logger, serviceDir: string = process.cwd()): Services {
  return {
    config,
    log,
    tickets: new TicketStore(pool),
    runs: new RunStore(pool),
    jira: new JiraClient({ baseUrl: config.jira.baseUrl, email: config.jira.email, apiToken: config.jira.apiToken }),
    ado: new AdoClient(config.ado),
    workspace: new Workspace({
      repoPath: config.repo.path,
      worktreeDir: config.repo.worktreeDir,
      baseBranch: config.repo.baseBranch,
      botName: config.repo.botName,
      botEmail: config.repo.botEmail,
      flutterBin: config.tools.flutter,
      token: config.ado.token,
    }),
    runner: new AgentRunner({ config, serviceSecrets: serviceSecretFiles(serviceDir) }),
    gate: createGate(config.policy.gateCommands, gateEnvironment(config)),
    protectedPaths: new ProtectedPaths(config.policy.protectedPaths),
  };
}

/** Starts the service: migrates the database, checks the Jira sign-in, recovers interrupted tickets, and begins polling. */
export async function startService(config: Config, log: Logger): Promise<Service> {
  const pool = new pg.Pool({ connectionString: config.databaseUrl });
  try {
    const applied = await migrate(pool);
    if (applied.length > 0) log.info({ migrations: applied }, "database migrated");
    const services = buildServices(config, pool, log);
    const jira = services.jira as JiraClient;
    const me = await jira.currentUser();
    log.info({ jiraUser: me.displayName, trigger: config.jira.triggerLabel, concurrency: config.limits.concurrency, model: config.model }, "service started");

    const pipeline = new Pipeline(services);
    const poller = new Poller(services, pipeline);
    await poller.recover();
    poller.start();
    return {
      services,
      pipeline,
      poller,
      stop: async () => {
        await poller.stop();
        await pipeline.shutdown();
        await pool.end();
      },
    };
  } catch (err) {
    await pool.end();
    throw err;
  }
}
