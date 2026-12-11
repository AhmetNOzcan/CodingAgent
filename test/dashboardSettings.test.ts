import { describe, expect, it } from "vitest";
import { DashboardSettingsError, loadDashboardSettings } from "../src/dashboard/settings.js";

const base = { DASHBOARD_DATABASE_URL: "postgres://dash:secret@db.internal/agent", JIRA_BASE_URL: "https://example.atlassian.net/" };

function problems(env: Record<string, string | undefined>): string[] {
  try {
    loadDashboardSettings(env);
  } catch (err) {
    if (err instanceof DashboardSettingsError) return err.problems;
    throw err;
  }
  throw new Error("expected the settings to be refused");
}

describe("dashboard settings", () => {
  it("loads with only its own settings and applies the defaults", () => {
    // No Jira token, Azure DevOps token, or Claude key anywhere in the environment.
    expect(loadDashboardSettings(base)).toEqual({
      databaseUrl: "postgres://dash:secret@db.internal/agent",
      jiraBaseUrl: "https://example.atlassian.net",
      host: "127.0.0.1",
      port: 8787,
      monthlyCostCapUsd: 200,
      ticketCostCapUsd: 10,
      budgetTimeZone: "UTC",
    });
  });

  it("reads every setting", () => {
    const settings = loadDashboardSettings({
      ...base,
      DASHBOARD_HOST: "0.0.0.0",
      DASHBOARD_PORT: "9000",
      MONTHLY_COST_CAP_USD: "350.5",
      TICKET_COST_CAP_USD: "25",
      BUDGET_TIME_ZONE: "Europe/Istanbul",
    });
    expect(settings).toMatchObject({ host: "0.0.0.0", port: 9000, monthlyCostCapUsd: 350.5, ticketCostCapUsd: 25, budgetTimeZone: "Europe/Istanbul" });
  });

  it("names a missing required setting", () => {
    expect(problems({ JIRA_BASE_URL: base.JIRA_BASE_URL })).toEqual(["DASHBOARD_DATABASE_URL is required"]);
    expect(problems({})).toEqual(["DASHBOARD_DATABASE_URL is required", "JIRA_BASE_URL is required"]);
  });

  it("treats an empty value as not set", () => {
    expect(problems({ ...base, DASHBOARD_DATABASE_URL: "  " })).toEqual(["DASHBOARD_DATABASE_URL is required"]);
    expect(loadDashboardSettings({ ...base, DASHBOARD_PORT: "" }).port).toBe(8787);
  });

  it("refuses an invalid port, cap, or time zone, naming the setting", () => {
    expect(problems({ ...base, DASHBOARD_PORT: "http" })).toEqual(["DASHBOARD_PORT must be a number"]);
    expect(problems({ ...base, DASHBOARD_PORT: "70000" })).toEqual(["DASHBOARD_PORT must be between 1 and 65535"]);
    expect(problems({ ...base, DASHBOARD_PORT: "80.5" })).toEqual(["DASHBOARD_PORT must be a whole number"]);
    expect(problems({ ...base, MONTHLY_COST_CAP_USD: "0" })).toEqual(["MONTHLY_COST_CAP_USD must be positive"]);
    expect(problems({ ...base, BUDGET_TIME_ZONE: "Mars/Olympus" })).toEqual(["BUDGET_TIME_ZONE must be an IANA time zone"]);
    expect(problems({ ...base, JIRA_BASE_URL: "example.atlassian.net" })).toEqual(["JIRA_BASE_URL must start with http:// or https://"]);
  });

  it("never puts a value in the message", () => {
    try {
      loadDashboardSettings({ ...base, DASHBOARD_PORT: "not-a-port-value" });
    } catch (err) {
      expect((err as Error).message).not.toContain("not-a-port-value");
      expect((err as Error).message).not.toContain("secret");
    }
  });

  it("ignores the service's settings, so it does not depend on them", () => {
    const settings = loadDashboardSettings({ ...base, DATABASE_URL: "postgres://service", ANTHROPIC_API_KEY: "sk-x", JIRA_API_TOKEN: "t", ADO_TOKEN: "t" });
    expect(JSON.stringify(settings)).not.toMatch(/sk-x|postgres:\/\/service/);
  });
});
