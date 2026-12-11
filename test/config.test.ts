import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DASHBOARD_SETTING_KEYS } from "../src/dashboard/settings.js";
import {
  CONFIG_KEYS,
  ConfigError,
  DEFAULT_COMMAND_ALLOWLIST,
  DEFAULT_GATE_COMMANDS,
  DEFAULT_PROTECTED_PATHS,
  branchFor,
  loadConfig,
} from "../src/config.js";

const minimal = {
  DATABASE_URL: "postgres://agent:agent@127.0.0.1:5433/jira_coding_agent",
  ANTHROPIC_API_KEY: "sk-test",
  JIRA_BASE_URL: "https://example.atlassian.net/",
  JIRA_EMAIL: "bot@example.com",
  JIRA_API_TOKEN: "jira-token",
  ADO_BASE_URL: "https://ado.example.com",
  ADO_COLLECTION: "Collection",
  ADO_PROJECT: "Project",
  ADO_REPOSITORY: "Repo",
  ADO_TOKEN: "ado-token",
  REPO_PATH: "/srv/agent/clone",
  WORKTREE_DIR: "/srv/agent/worktrees",
  SESSION_DIR: "/srv/agent/sessions",
};

function problems(env: Record<string, string | undefined>): string[] {
  try {
    loadConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe("loadConfig defaults", () => {
  const config = loadConfig(minimal);

  it("uses the documented defaults", () => {
    expect(config.limits.concurrency).toBe(1);
    expect(config.repo.baseBranch).toBe("main");
    expect(config.limits.fixRounds).toBe(3);
    expect(config.limits.budgetTimeZone).toBe("UTC");
    expect(config.limits.ticketCostCapUsd).toBe(10);
    expect(config.limits.monthlyCostCapUsd).toBe(200);
    expect(config.ado.apiVersion).toBe("7.0");
    expect(config.jira.triggerLabel).toBe("aiagent");
    expect(config.repo.branchPattern).toBe("ai/<KEY>");
  });

  it("allows no network hosts and no extra writable directories by default", () => {
    expect(config.sandbox.allowedHosts).toEqual([]);
    expect(config.sandbox.writableDirs).toEqual([]);
  });

  it("uses the default allowlist, gate, and protected paths", () => {
    expect(config.policy.commandAllowlist).toEqual(DEFAULT_COMMAND_ALLOWLIST);
    expect(config.policy.gateCommands).toEqual(DEFAULT_GATE_COMMANDS);
    expect(config.policy.protectedPaths).toEqual(DEFAULT_PROTECTED_PATHS);
  });

  it("does not let the agent fetch dependencies or run tests with an implicit fetch", () => {
    expect(config.policy.commandAllowlist).not.toContain("flutter pub get");
    expect(config.policy.commandAllowlist).not.toContain("flutter test");
    expect(config.policy.commandAllowlist).toContain("flutter test --no-pub");
  });

  it("derives the JQL from the trigger label and trims the base URL", () => {
    expect(config.jira.jql).toBe('labels = "aiagent" ORDER BY created ASC');
    expect(config.jira.baseUrl).toBe("https://example.atlassian.net");
  });

  it("converts durations to milliseconds", () => {
    expect(config.limits.runTimeoutMs).toBe(60 * 60_000);
    expect(config.limits.pollIntervalMs).toBe(60_000);
  });
});

describe("loadConfig overrides", () => {
  it("reads values and lists from the environment", () => {
    const config = loadConfig({
      ...minimal,
      CONCURRENCY: "3",
      BASE_BRANCH: "develop",
      MONTHLY_COST_CAP_USD: "50.5",
      BUDGET_TIME_ZONE: "Europe/Istanbul",
      JIRA_TRIGGER_LABEL: "robot",
      GATE_COMMANDS: "dart analyze, flutter analyze",
      PROTECTED_PATHS: "ci/**\nsecrets/**",
      SANDBOX_WRITABLE_DIRS: "/opt/flutter/bin/cache,/home/agent/.pub-cache",
      SANDBOX_ALLOWED_HOSTS: "pub.dev",
    });
    expect(config.limits.concurrency).toBe(3);
    expect(config.repo.baseBranch).toBe("develop");
    expect(config.limits.monthlyCostCapUsd).toBe(50.5);
    expect(config.limits.budgetTimeZone).toBe("Europe/Istanbul");
    expect(config.jira.jql).toContain('"robot"');
    expect(config.policy.gateCommands).toEqual(["dart analyze", "flutter analyze"]);
    expect(config.policy.protectedPaths).toEqual(["ci/**", "secrets/**"]);
    expect(config.sandbox.writableDirs).toEqual(["/opt/flutter/bin/cache", "/home/agent/.pub-cache"]);
    expect(config.sandbox.allowedHosts).toEqual(["pub.dev"]);
  });

  it("builds the branch name from the pattern", () => {
    expect(branchFor(loadConfig(minimal), "THUB-123")).toBe("ai/THUB-123");
    expect(branchFor(loadConfig({ ...minimal, BRANCH_PATTERN: "bot/<KEY>/work" }), "THUB-9")).toBe("bot/THUB-9/work");
  });
});

describe("loadConfig validation", () => {
  it.each(Object.keys(minimal))("rejects a missing %s", (name) => {
    const env: Record<string, string | undefined> = { ...minimal, [name]: undefined };
    expect(problems(env).join("\n")).toContain(name);
  });

  it("reports every missing value at once", () => {
    expect(problems({}).length).toBeGreaterThanOrEqual(Object.keys(minimal).length);
  });

  it("rejects a worktree directory under a dot-prefixed directory", () => {
    expect(problems({ ...minimal, WORKTREE_DIR: "/srv/agent/.claude/worktrees" })).toContain(
      "WORKTREE_DIR must not contain a dot-prefixed directory",
    );
  });

  it("rejects relative paths, bad numbers, bad time zones, and a pattern without the key", () => {
    expect(problems({ ...minimal, REPO_PATH: "clone" }).join()).toContain("REPO_PATH must be an absolute path");
    expect(problems({ ...minimal, CONCURRENCY: "0" }).join()).toContain("CONCURRENCY must be positive");
    expect(problems({ ...minimal, CONCURRENCY: "two" }).join()).toContain("CONCURRENCY must be a number");
    expect(problems({ ...minimal, BUDGET_TIME_ZONE: "Mars/Olympus" }).join()).toContain("IANA time zone");
    expect(problems({ ...minimal, BRANCH_PATTERN: "ai/ticket" }).join()).toContain("<KEY>");
    expect(problems({ ...minimal, JIRA_BASE_URL: "example.atlassian.net" }).join()).toContain("http");
  });
});

describe(".env.example", () => {
  const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  // Settings appear as KEY=value, or commented out as "# KEY=value" when optional.
  const mentioned = [...example.matchAll(/^#? ?([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((match) => ({ key: match[1] as string, value: (match[2] as string).trim(), active: !match[0].startsWith("#") }));

  it("documents every setting the service reads, and nothing it does not", () => {
    const keys = mentioned.map((entry) => entry.key).filter((key) => key !== "JIRA_TEST_ISSUE");
    expect([...keys].sort()).toEqual([...CONFIG_KEYS].sort());
  });

  it("loads once the empty required values are filled in", () => {
    const env: Record<string, string> = {};
    for (const entry of mentioned) if (entry.active) env[entry.key] = entry.value === "" ? "filled-in" : entry.value;
    const config = loadConfig(env);
    expect(config.databaseUrl).toBe("postgres://agent:agent@127.0.0.1:5433/jira_coding_agent");
    expect(config.sandbox.writableDirs).toEqual(["/home/agent/.pub-cache", "/opt/flutter/bin/cache"]);
    expect(config.limits).toMatchObject({ concurrency: 1, ticketCostCapUsd: 10, monthlyCostCapUsd: 200 });
  });

  it("shows the real defaults for the optional settings", () => {
    const defaults = loadConfig(Object.fromEntries(mentioned.filter((entry) => entry.active).map((entry) => [entry.key, entry.value === "" ? "x" : entry.value])));
    const shown = Object.fromEntries(mentioned.filter((entry) => !entry.active && entry.value !== "").map((entry) => [entry.key, entry.value]));
    expect(shown).toMatchObject({
      AGENT_MODEL: defaults.model,
      JIRA_TRIGGER_LABEL: defaults.jira.triggerLabel,
      ADO_API_VERSION: defaults.ado.apiVersion,
      BASE_BRANCH: defaults.repo.baseBranch,
      BRANCH_PATTERN: defaults.repo.branchPattern,
      BOT_NAME: defaults.repo.botName,
      BOT_EMAIL: defaults.repo.botEmail,
      CONCURRENCY: String(defaults.limits.concurrency),
      TICKET_COST_CAP_USD: String(defaults.limits.ticketCostCapUsd),
      MONTHLY_COST_CAP_USD: String(defaults.limits.monthlyCostCapUsd),
      BUDGET_TIME_ZONE: defaults.limits.budgetTimeZone,
      RUN_TIMEOUT_MINUTES: String(defaults.limits.runTimeoutMs / 60_000),
      FIX_ROUNDS: String(defaults.limits.fixRounds),
      POLL_INTERVAL_SECONDS: String(defaults.limits.pollIntervalMs / 1000),
    });
  });
});

describe("README.md", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const named = new Set([...readme.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)`/g)].map((match) => match[1] as string));

  it("names only configuration keys that exist", () => {
    // Environment variables that are not settings of the service.
    const other = new Set(["PUB_CACHE"]);
    expect([...named].filter((key) => !CONFIG_KEYS.includes(key) && !DASHBOARD_SETTING_KEYS.includes(key) && !other.has(key))).toEqual([]);
  });

  it("documents every configuration key", () => {
    expect(CONFIG_KEYS.filter((key) => !readme.includes(`\`${key}\``))).toEqual([]);
  });

  it("documents every setting of the dashboard, and the example file lists them all", () => {
    expect(DASHBOARD_SETTING_KEYS.filter((key) => !readme.includes(`\`${key}\``))).toEqual([]);
    const example = readFileSync(new URL("../.env.dashboard.example", import.meta.url), "utf8");
    expect(DASHBOARD_SETTING_KEYS.filter((key) => !new RegExp(`^(# )?${key}=`, "m").test(example))).toEqual([]);
  });
});

describe("tool executables", () => {
  it("resolves a bare command name on PATH, so the agent's fixed PATH can include its directory", () => {
    const config = loadConfig({ ...minimal, FLUTTER_BIN: "sh", DART_BIN: "no-such-tool-xyz", PATH: "/nonexistent:/bin" });
    expect(config.tools.flutter).toBe("/bin/sh");
    expect(config.tools.dart).toBe("no-such-tool-xyz");
  });

  it("keeps a configured path as it is", () => {
    expect(loadConfig({ ...minimal, FLUTTER_BIN: "/opt/flutter/bin/flutter", PATH: "/bin" }).tools.flutter).toBe("/opt/flutter/bin/flutter");
  });
});

