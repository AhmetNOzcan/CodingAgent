import type { SandboxSettings } from "@anthropic-ai/claude-agent-sdk";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Config } from "../config.js";

/** Credential locations that programs run by the agent may never read, whatever is configured. */
export function defaultDenyRead(home: string = homedir()): string[] {
  return [".ssh", ".aws", ".netrc", ".git-credentials", ".config/gh", ".azure"].map((entry) => join(home, entry));
}

/**
 * The OS sandbox for every command the agent starts.
 *
 * Writes: the worktree (implicit, it is the working directory) plus the
 * configured tool directories. Network: only the configured hosts, none by
 * default; loopback binding is on because `flutter test` needs it. If the
 * sandbox cannot be set up the run is refused rather than run unsandboxed.
 */
export function buildSandboxSettings(sandbox: Config["sandbox"], serviceSecrets: readonly string[], home: string = homedir()): SandboxSettings {
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    network: {
      allowedDomains: [...sandbox.allowedHosts],
      allowLocalBinding: true,
    },
    filesystem: {
      allowWrite: [...sandbox.writableDirs],
      denyRead: [...new Set([...serviceSecrets, ...defaultDenyRead(home), ...sandbox.denyRead])],
    },
  };
}
