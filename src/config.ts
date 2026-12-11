import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";

/** Labels the service owns on a ticket. Exactly one is present once claimed. */
export const STATE_LABELS = {
  working: "ai-working",
  waiting: "ai-waiting",
  prOpen: "ai-pr-open",
  failed: "ai-failed",
} as const;
export type StateLabel = (typeof STATE_LABELS)[keyof typeof STATE_LABELS];
export const ALL_STATE_LABELS: readonly StateLabel[] = Object.values(STATE_LABELS);

export const DEFAULT_COMMAND_ALLOWLIST = [
  "flutter analyze",
  "flutter test --no-pub",
  "flutter pub get --offline",
  "dart analyze",
  "dart test",
  "dart format",
  "dart fix",
  "dart run build_runner",
  "bloc lint",
  "tool/test.sh",
  "tool/verify_tokens.sh",
  "tool/verify_strings.sh",
  "tool/verify_conventions.sh",
  "git status",
  "git diff",
  "git log",
];

export const DEFAULT_GATE_COMMANDS = [
  "dart analyze",
  "flutter analyze",
  "bloc lint apps packages",
  "tool/verify_tokens.sh",
  "tool/verify_strings.sh",
  "tool/verify_conventions.sh",
];

export const DEFAULT_PROTECTED_PATHS = [
  ".azuredevops/**",
  ".github/**",
  ".claude/**",
  "CLAUDE.md",
  "hooks/**",
  "tool/**",
  "analysis_options.yaml",
  "**/fastlane/**",
  "**/Gemfile*",
  "apps/*/android/**/*.gradle*",
  "apps/*/android/gradle.properties",
  "**/*.xcodeproj/**",
  "**/*.entitlements",
  "**/google-services.json",
  "**/GoogleService-Info.plist",
  "apps/*/config/**",
  "apps/*/scripts/**",
  "**/pubspec.yaml",
  "pubspec.lock",
];

/** Splits a comma- or newline-separated value; empty input means "not set". */
function list(value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

const required = (name: string) => z.string({ error: `${name} is required` }).trim().min(1, `${name} is required`);
const positiveInt = (name: string, fallback: number) =>
  z.coerce.number({ error: `${name} must be a number` }).int(`${name} must be a whole number`).positive(`${name} must be positive`).default(fallback);
const positiveNumber = (name: string, fallback: number) =>
  z.coerce.number({ error: `${name} must be a number` }).positive(`${name} must be positive`).default(fallback);
const url = (name: string) =>
  required(name)
    .refine((v) => /^https?:\/\//.test(v), `${name} must start with http:// or https://`)
    .transform((v) => v.replace(/\/+$/, ""));
const absoluteDir = (name: string) =>
  required(name)
    .refine((v) => isAbsolute(v), `${name} must be an absolute path`)
    .transform((v) => resolve(v));

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const envObject = z.object({
    DATABASE_URL: required("DATABASE_URL"),
    ANTHROPIC_API_KEY: required("ANTHROPIC_API_KEY"),
    AGENT_MODEL: z.string().trim().min(1).default("claude-sonnet-5-5"),

    JIRA_BASE_URL: url("JIRA_BASE_URL"),
    JIRA_EMAIL: required("JIRA_EMAIL"),
    JIRA_API_TOKEN: required("JIRA_API_TOKEN"),
    JIRA_TRIGGER_LABEL: z.string().trim().min(1).default("aiagent"),
    JIRA_JQL: z.string().trim().min(1).optional(),

    ADO_BASE_URL: url("ADO_BASE_URL"),
    ADO_COLLECTION: required("ADO_COLLECTION"),
    ADO_PROJECT: required("ADO_PROJECT"),
    ADO_REPOSITORY: required("ADO_REPOSITORY"),
    ADO_TOKEN: required("ADO_TOKEN"),
    ADO_API_VERSION: z.string().trim().min(1).default("7.0"),

    REPO_PATH: absoluteDir("REPO_PATH"),
    WORKTREE_DIR: absoluteDir("WORKTREE_DIR"),
    SESSION_DIR: absoluteDir("SESSION_DIR"),
    BASE_BRANCH: z.string().trim().min(1).default("main"),
    BRANCH_PATTERN: z
      .string()
      .trim()
      .default("ai/<KEY>")
      .refine((v) => v.includes("<KEY>"), "BRANCH_PATTERN must contain <KEY>"),
    BOT_NAME: z.string().trim().min(1).default("AI Coding Agent"),
    BOT_EMAIL: z.string().trim().min(1).default("ai-coding-agent@noreply.invalid"),

    FLUTTER_BIN: z.string().trim().min(1).default("flutter"),
    DART_BIN: z.string().trim().min(1).default("dart"),

    CONCURRENCY: positiveInt("CONCURRENCY", 1),
    TICKET_COST_CAP_USD: positiveNumber("TICKET_COST_CAP_USD", 10),
    MONTHLY_COST_CAP_USD: positiveNumber("MONTHLY_COST_CAP_USD", 200),
    BUDGET_TIME_ZONE: z.string().trim().default("UTC").refine(isTimeZone, "BUDGET_TIME_ZONE must be an IANA time zone"),
    RUN_TIMEOUT_MINUTES: positiveNumber("RUN_TIMEOUT_MINUTES", 60),
    FIX_ROUNDS: z.coerce.number({ error: "FIX_ROUNDS must be a number" }).int().min(0, "FIX_ROUNDS must not be negative").default(3),
    POLL_INTERVAL_SECONDS: positiveNumber("POLL_INTERVAL_SECONDS", 60),

    COMMAND_ALLOWLIST: z.string().optional(),
    GATE_COMMANDS: z.string().optional(),
    PROTECTED_PATHS: z.string().optional(),
    SANDBOX_WRITABLE_DIRS: z.string().optional(),
    SANDBOX_ALLOWED_HOSTS: z.string().optional(),
    SANDBOX_DENY_READ: z.string().optional(),
});

/** Every environment variable the service reads. */
export const CONFIG_KEYS: readonly string[] = Object.keys(envObject.shape);

const envSchema = envObject.superRefine((env, ctx) => {
    // bloc lint skips every path that has a dot-prefixed segment.
    if (typeof env.WORKTREE_DIR === "string" && env.WORKTREE_DIR.split(sep).some((segment) => segment.startsWith("."))) {
      ctx.addIssue({ code: "custom", path: ["WORKTREE_DIR"], message: "WORKTREE_DIR must not contain a dot-prefixed directory" });
    }
});

export interface Config {
  databaseUrl: string;
  anthropicApiKey: string;
  model: string;
  jira: { baseUrl: string; email: string; apiToken: string; triggerLabel: string; jql: string };
  ado: { baseUrl: string; collection: string; project: string; repository: string; token: string; apiVersion: string };
  repo: {
    path: string;
    worktreeDir: string;
    sessionDir: string;
    baseBranch: string;
    branchPattern: string;
    botName: string;
    botEmail: string;
  };
  tools: { flutter: string; dart: string };
  limits: {
    concurrency: number;
    ticketCostCapUsd: number;
    monthlyCostCapUsd: number;
    budgetTimeZone: string;
    runTimeoutMs: number;
    fixRounds: number;
    pollIntervalMs: number;
  };
  policy: { commandAllowlist: string[]; gateCommands: string[]; protectedPaths: string[] };
  sandbox: { writableDirs: string[]; allowedHosts: string[]; denyRead: string[] };
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

/** Branch name for a ticket, e.g. `ai/THUB-123`. */
export function branchFor(config: Pick<Config, "repo">, ticketKey: string): string {
  return config.repo.branchPattern.replace("<KEY>", ticketKey);
}

/**
 * A bare command name is looked up on PATH once, at start. The agent runs with
 * a fixed PATH of its own, so it can only find the tools by their directory.
 */
function resolveExecutable(command: string, searchPath: string | undefined): string {
  if (command.includes(sep)) return command;
  for (const dir of (searchPath ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not in this directory
    }
  }
  return command;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError([...new Set(parsed.error.issues.map((issue) => issue.message))]);
  }
  const e = parsed.data;
  return {
    databaseUrl: e.DATABASE_URL,
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    model: e.AGENT_MODEL,
    jira: {
      baseUrl: e.JIRA_BASE_URL,
      email: e.JIRA_EMAIL,
      apiToken: e.JIRA_API_TOKEN,
      triggerLabel: e.JIRA_TRIGGER_LABEL,
      jql: e.JIRA_JQL ?? `labels = "${e.JIRA_TRIGGER_LABEL}" ORDER BY created ASC`,
    },
    ado: {
      baseUrl: e.ADO_BASE_URL,
      collection: e.ADO_COLLECTION,
      project: e.ADO_PROJECT,
      repository: e.ADO_REPOSITORY,
      token: e.ADO_TOKEN,
      apiVersion: e.ADO_API_VERSION,
    },
    repo: {
      path: e.REPO_PATH,
      worktreeDir: e.WORKTREE_DIR,
      sessionDir: e.SESSION_DIR,
      baseBranch: e.BASE_BRANCH,
      branchPattern: e.BRANCH_PATTERN,
      botName: e.BOT_NAME,
      botEmail: e.BOT_EMAIL,
    },
    tools: { flutter: resolveExecutable(e.FLUTTER_BIN, env.PATH), dart: resolveExecutable(e.DART_BIN, env.PATH) },
    limits: {
      concurrency: e.CONCURRENCY,
      ticketCostCapUsd: e.TICKET_COST_CAP_USD,
      monthlyCostCapUsd: e.MONTHLY_COST_CAP_USD,
      budgetTimeZone: e.BUDGET_TIME_ZONE,
      runTimeoutMs: Math.round(e.RUN_TIMEOUT_MINUTES * 60_000),
      fixRounds: e.FIX_ROUNDS,
      pollIntervalMs: Math.round(e.POLL_INTERVAL_SECONDS * 1000),
    },
    policy: {
      commandAllowlist: list(e.COMMAND_ALLOWLIST) ?? DEFAULT_COMMAND_ALLOWLIST,
      gateCommands: list(e.GATE_COMMANDS) ?? DEFAULT_GATE_COMMANDS,
      protectedPaths: list(e.PROTECTED_PATHS) ?? DEFAULT_PROTECTED_PATHS,
    },
    sandbox: {
      writableDirs: list(e.SANDBOX_WRITABLE_DIRS) ?? [],
      allowedHosts: list(e.SANDBOX_ALLOWED_HOSTS) ?? [],
      denyRead: list(e.SANDBOX_DENY_READ) ?? [],
    },
  };
}
