import { isInside } from "./paths.js";

export type ShellDecision = { allowed: true } | { allowed: false; reason: string };

export interface ShellContext {
  /** The ticket's worktree; nothing outside it may be the working directory. */
  worktree: string;
  /** The shell's current directory. The shell tool keeps it between commands. */
  cwd: string;
  /** Allowed command prefixes, e.g. `flutter analyze`. */
  allowlist: readonly string[];
}

/** Shell syntax that would let one approved command carry another. Refused outright rather than parsed. */
const FORBIDDEN_SYNTAX: ReadonlyArray<[RegExp, string]> = [
  [/[\n\r]/, "multiple lines"],
  [/;/, "command chaining (;)"],
  [/&/, "command chaining or background execution (&)"],
  [/\|/, "pipes (|)"],
  [/[<>]/, "redirection (< or >)"],
  [/`/, "command substitution (`)"],
  [/\$/, "variable or command substitution ($)"],
];

/** Git options that read or write outside the repository even on a read-only subcommand. */
const FORBIDDEN_GIT_OPTIONS = ["--no-index", "--output", "--ext-diff", "--textconv"];

const deny = (reason: string): ShellDecision => ({ allowed: false, reason });

/**
 * Decides whether the agent may run a shell command.
 *
 * Accepted form: an allowed prefix, optionally preceded by
 * `cd <directory inside the worktree> &&`. This is a guard that keeps the
 * agent on intended commands; the sandbox is the actual boundary.
 */
export function checkShellCommand(command: string, context: ShellContext): ShellDecision {
  let rest = command.trim();
  if (rest === "") return deny("empty command");

  const cd = /^cd\s+("[^"]*"|'[^']*'|[^\s;&|<>`$]+)\s*&&\s*([\s\S]*)$/.exec(rest);
  if (cd) {
    const target = (cd[1] as string).replace(/^(["'])(.*)\1$/, "$2");
    if (/\$|`/.test(target)) return deny("the cd target must be a plain path");
    if (!isInside(context.worktree, target, context.cwd)) return deny(`cd target is outside the worktree: ${target}`);
    rest = (cd[2] as string).trim();
  } else if (/^cd(\s|$)/.test(rest)) {
    return deny("cd is only allowed as `cd <directory inside the worktree> && <allowed command>`");
  }

  for (const [pattern, name] of FORBIDDEN_SYNTAX) {
    if (pattern.test(rest)) return deny(`${name} is not allowed; run one allowed command at a time`);
  }

  // `./tool/test.sh` and `tool/test.sh` are the same command.
  const normalized = rest.replace(/^\.\//, "").replace(/\s+/g, " ");
  const prefix = context.allowlist.find((allowed) => normalized === allowed || normalized.startsWith(allowed + " "));
  if (!prefix) {
    if (/^flutter test(\s|$)/.test(normalized)) return deny("run tests as `flutter test --no-pub ...`; fetching dependencies is not available");
    if (/^(flutter|dart) pub(\s|$)/.test(normalized)) return deny("fetching or changing dependencies is not available; if the ticket needs it, declare it not doable");
    return deny(`command is not on the allowlist: ${normalized.split(" ").slice(0, 3).join(" ")}`);
  }

  if (prefix.startsWith("git ")) {
    const tokens = normalized.split(" ");
    const bad = tokens.find((token) => FORBIDDEN_GIT_OPTIONS.some((option) => token === option || token.startsWith(option + "=")));
    if (bad) return deny(`git option ${bad} is not allowed`);
  }
  return { allowed: true };
}
