import { z } from "zod";

/**
 * The dashboard's settings. They are read from its own file
 * (`.env.dashboard`), never from the service's, so the dashboard process
 * holds no Jira, Azure DevOps, or Claude credential.
 */
export interface DashboardSettings {
  /** Connection URL of a role that can only read. */
  databaseUrl: string;
  /** For links to tickets. */
  jiraBaseUrl: string;
  host: string;
  port: number;
  /** The three below repeat the service's settings of the same names and must be given the same values. */
  monthlyCostCapUsd: number;
  ticketCostCapUsd: number;
  budgetTimeZone: string;
}

export class DashboardSettingsError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid dashboard configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "DashboardSettingsError";
  }
}

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const required = (name: string) => z.string({ error: `${name} is required` }).trim().min(1, `${name} is required`);
const positiveNumber = (name: string, fallback: number) =>
  z.coerce.number({ error: `${name} must be a number` }).positive(`${name} must be positive`).default(fallback);

const schema = z.object({
  DASHBOARD_DATABASE_URL: required("DASHBOARD_DATABASE_URL"),
  JIRA_BASE_URL: required("JIRA_BASE_URL")
    .refine((v) => /^https?:\/\//.test(v), "JIRA_BASE_URL must start with http:// or https://")
    .transform((v) => v.replace(/\/+$/, "")),
  // Loopback unless set: listening on the network is a deliberate choice.
  DASHBOARD_HOST: z.string().trim().min(1, "DASHBOARD_HOST must not be empty").default("127.0.0.1"),
  DASHBOARD_PORT: z.coerce
    .number({ error: "DASHBOARD_PORT must be a number" })
    .int("DASHBOARD_PORT must be a whole number")
    .min(1, "DASHBOARD_PORT must be between 1 and 65535")
    .max(65535, "DASHBOARD_PORT must be between 1 and 65535")
    .default(8787),
  MONTHLY_COST_CAP_USD: positiveNumber("MONTHLY_COST_CAP_USD", 200),
  TICKET_COST_CAP_USD: positiveNumber("TICKET_COST_CAP_USD", 10),
  BUDGET_TIME_ZONE: z.string().trim().default("UTC").refine(isTimeZone, "BUDGET_TIME_ZONE must be an IANA time zone"),
});

/** Every environment variable the dashboard reads. */
export const DASHBOARD_SETTING_KEYS: readonly string[] = Object.keys(schema.shape);

export function loadDashboardSettings(env: Record<string, string | undefined> = process.env): DashboardSettings {
  // An empty value means "not set", as in an env file line with nothing after the equals sign.
  const given = Object.fromEntries(DASHBOARD_SETTING_KEYS.map((key) => [key, env[key]?.trim() === "" ? undefined : env[key]]));
  const parsed = schema.safeParse(given);
  if (!parsed.success) {
    // Names of the settings only; values are never printed.
    throw new DashboardSettingsError([...new Set(parsed.error.issues.map((issue) => issue.message))]);
  }
  const e = parsed.data;
  return {
    databaseUrl: e.DASHBOARD_DATABASE_URL,
    jiraBaseUrl: e.JIRA_BASE_URL,
    host: e.DASHBOARD_HOST,
    port: e.DASHBOARD_PORT,
    monthlyCostCapUsd: e.MONTHLY_COST_CAP_USD,
    ticketCostCapUsd: e.TICKET_COST_CAP_USD,
    budgetTimeZone: e.BUDGET_TIME_ZONE,
  };
}
