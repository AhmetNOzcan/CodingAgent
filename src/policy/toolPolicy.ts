import { existsSync } from "node:fs";
import { join } from "node:path";
import { relativeInside } from "./paths.js";
import type { ProtectedPaths } from "./protected.js";
import { checkShellCommand } from "./shell.js";

export type ToolDecision = { allow: true } | { allow: false; reason: string };

export interface ToolPolicyContext {
  worktree: string;
  /** The session's current directory as the SDK reports it. */
  cwd: string;
  allowlist: readonly string[];
  protectedPaths: ProtectedPaths;
  /** Fully qualified names of the service's own tools, e.g. `mcp__service__ask_human`. */
  serviceTools: readonly string[];
}

const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);
const WRITE_TOOLS = new Set(["Edit", "Write"]);

/** The file tools and shell tool the agent is given. Everything else is denied. */
export const AGENT_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "Bash"] as const;

const deny = (reason: string): ToolDecision => ({ allow: false, reason });

/**
 * The single decision point for every tool call the agent makes. It never
 * defers to a person: a call is either allowed or refused with a reason the
 * agent can act on.
 */
export function decideToolUse(toolName: string, input: unknown, context: ToolPolicyContext): ToolDecision {
  const args = (input !== null && typeof input === "object" ? input : {}) as Record<string, unknown>;

  if (context.serviceTools.includes(toolName)) return { allow: true };

  if (toolName === "Bash") {
    if (typeof args.command !== "string") return deny("missing command");
    if (args.run_in_background === true) return deny("background commands are not allowed");
    const decision = checkShellCommand(args.command, context);
    return decision.allowed ? { allow: true } : deny(decision.reason);
  }

  if (READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName)) {
    const raw = args.file_path ?? args.path;
    // Glob and Grep default to the current directory when no path is given.
    const path = typeof raw === "string" && raw !== "" ? raw : context.cwd;
    const relative = relativeInside(context.worktree, path, context.cwd);
    if (relative === null) return deny(`path is outside the ticket's worktree: ${path}`);
    if (WRITE_TOOLS.has(toolName)) {
      const pattern = context.protectedPaths.patternFor(relative);
      // An existing workspace member's manifest may be edited: delivery accepts only an added
      // dependency on another workspace package and fails the ticket on anything else.
      if (pattern && /\/pubspec\.yaml$/.test(relative) && existsSync(join(context.worktree, relative))) return { allow: true };
      if (pattern) return deny(`${relative} is a protected path (${pattern}) and must not be changed; if the ticket cannot be done without it, declare it not doable`);
    }
    return { allow: true };
  }

  return deny(`the tool ${toolName} is not available in this environment`);
}
