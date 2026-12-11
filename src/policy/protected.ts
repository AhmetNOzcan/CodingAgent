/**
 * Glob matching for protected paths. Paths are relative to the repository
 * root and use forward slashes.
 *
 * - `*` matches within one path segment, `?` one character
 * - `**` matches any number of segments, including none
 * - a pattern is anchored at the root: `CLAUDE.md` protects only the root
 *   file, `**\/pubspec.yaml` protects that file at every depth
 */
function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          source += "(?:.*/)?"; // `**/` also matches zero directories
          i += 2;
        } else {
          source += ".*";
          i += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

export class ProtectedPaths {
  private readonly matchers: ReadonlyArray<{ pattern: string; regex: RegExp }>;

  constructor(patterns: readonly string[]) {
    this.matchers = patterns.map((pattern) => ({ pattern, regex: globToRegExp(pattern) }));
  }

  /** The pattern that protects `path`, or null. */
  patternFor(path: string): string | null {
    const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
    return this.matchers.find((matcher) => matcher.regex.test(normalized))?.pattern ?? null;
  }

  isProtected(path: string): boolean {
    return this.patternFor(path) !== null;
  }

  /** The subset of `paths` that is protected, in the order given. */
  filter(paths: readonly string[]): string[] {
    return paths.filter((path) => this.isProtected(path));
  }
}
