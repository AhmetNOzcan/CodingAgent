import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { Config } from "../config.js";
import { runCommand } from "../workspace/workspace.js";

export interface GateFailure {
  command: string;
  output: string;
}

export type Gate = (worktree: string) => Promise<GateFailure[]>;

/**
 * Environment for the checks. They run code from the worktree (analyzer
 * plugins, the repository's verification scripts), so they get none of the
 * service's credentials.
 */
export function gateEnvironment(config: Pick<Config, "tools">, base: Record<string, string | undefined> = process.env): Record<string, string> {
  const home = base.HOME ?? homedir();
  const toolDirs = [dirname(config.tools.flutter), dirname(config.tools.dart)].filter((dir) => dir !== ".");
  // Globally activated Dart tools such as `bloc` live in the pub cache.
  const pubBin = join(base.PUB_CACHE ?? join(home, ".pub-cache"), "bin");
  return {
    PATH: [...new Set([...toolDirs, pubBin, ...(base.PATH ?? "/usr/bin:/bin").split(delimiter)])].join(delimiter),
    HOME: home,
    ...(base.PUB_CACHE ? { PUB_CACHE: base.PUB_CACHE } : {}),
    ...(base.LANG ? { LANG: base.LANG } : {}),
    FLUTTER_SUPPRESS_ANALYTICS: "true",
    CI: "true",
  };
}

/**
 * Builds the check gate: runs every configured command in the worktree with
 * standard input closed and returns the ones that failed with their output.
 * All commands run even after one fails, so a fix round sees every problem.
 */
export function createGate(commands: readonly string[], env: Record<string, string>): Gate {
  return async (worktree) => {
    const failures: GateFailure[] = [];
    for (const command of commands) {
      const [program, ...args] = command.trim().split(/\s+/);
      if (!program) continue;
      const result = await runCommand(program, args, worktree, env);
      if (result.code !== 0) failures.push({ command, output: result.output.trim() === "" ? `exited with ${result.code ?? "an error"}` : result.output });
    }
    return failures;
  };
}
