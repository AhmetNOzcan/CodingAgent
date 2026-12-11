import { execFile } from "node:child_process";

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly output: string,
  ) {
    super(`git ${args.slice(0, 3).join(" ")} failed${exitCode === null ? "" : ` (exit ${exitCode})`}: ${output.trim().slice(0, 2000)}`);
    this.name = "GitError";
  }
}

export interface GitOptions {
  cwd: string;
  /** Azure DevOps personal access token; set only for commands that talk to the remote. */
  token?: string;
  /** Extra environment, e.g. a certificate bundle. Never put a token here. */
  env?: Record<string, string>;
}

/** Options placed before the subcommand on every call. */
const SAFE_OPTIONS = [
  // Never run hooks from the clone: the agent's worktrees share its .git directory.
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.ext.allow=never",
];

/**
 * The environment for the service's own git commands: nothing inherited
 * except PATH, no user or system git configuration, no prompts.
 *
 * A token is passed as configuration through environment variables. That
 * keeps it out of `.git/config`, out of any credential helper, and out of the
 * process argument list, where `git -c http.extraheader=...` would expose it.
 */
export function gitEnvironment(token?: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...extra,
  };
  if (token) {
    env.GIT_CONFIG_COUNT = "2";
    env.GIT_CONFIG_KEY_0 = "http.extraheader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`:${token}`).toString("base64")}`;
    env.GIT_CONFIG_KEY_1 = "credential.helper";
    env.GIT_CONFIG_VALUE_1 = "";
  }
  return env;
}

/** The full argument list for a git call. Exposed so tests can prove no secret is in it. */
export function gitArguments(args: readonly string[]): string[] {
  return [...SAFE_OPTIONS, ...args];
}

/** Runs one git command for the orchestrator and returns its standard output. */
export function runGit(args: readonly string[], options: GitOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      gitArguments(args),
      { cwd: options.cwd, env: gitEnvironment(options.token, options.env), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          let output = `${stderr}\n${stdout}`;
          if (options.token) {
            output = output.replaceAll(options.token, "<redacted>").replaceAll(Buffer.from(`:${options.token}`).toString("base64"), "<redacted>");
          }
          reject(new GitError(args, typeof error.code === "number" ? error.code : null, output));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}
