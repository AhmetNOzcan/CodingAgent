/**
 * Decides whether a change to a `pubspec.yaml` only adds dependencies on
 * other packages of the same pub workspace. Works on lines, not parsed YAML:
 * anything it does not recognise is refused.
 */

/** Workspace member package name → its version (undefined when it declares none). */
export type WorkspaceMembers = ReadonlyMap<string, string | undefined>;

const DEPENDENCY_SECTIONS = new Set(["dependencies", "dev_dependencies"]);
const TOP_LEVEL_KEY = /^([A-Za-z_][A-Za-z0-9_]*):/;
const ENTRY = /^ {2}([a-z_][a-z0-9_]*):[ \t]+([^\s#][^\s]*)[ \t]*(#.*)?$/;
const isNoise = (line: string): boolean => /^\s*(#.*)?$/.test(line);

function scalar(value: string): string {
  return value.replace(/^(["'])(.*)\1$/, "$2");
}

/** The value of a top-level scalar key such as `name` or `version`. */
export function topLevelValue(pubspec: string, key: string): string | undefined {
  for (const line of pubspec.split(/\r?\n/)) {
    const match = new RegExp(`^${key}:[ \\t]+([^\\s#][^#]*?)[ \\t]*(#.*)?$`).exec(line);
    if (match) return scalar((match[1] as string).trim());
  }
  return undefined;
}

/** The paths listed under `workspace:` of a root pubspec. */
export function workspacePaths(rootPubspec: string): string[] {
  const paths: string[] = [];
  let inside = false;
  for (const line of rootPubspec.split(/\r?\n/)) {
    if (/^workspace:\s*(#.*)?$/.test(line)) {
      inside = true;
    } else if (inside) {
      const item = /^\s+-\s+([^\s#]+)\s*(#.*)?$/.exec(line);
      if (item) paths.push(scalar(item[1] as string).replace(/\/+$/, ""));
      else if (!isNoise(line)) inside = false;
    }
  }
  return paths;
}

/** Reads the workspace's members with `read(path)`, which returns a file's content or null. */
export async function readWorkspaceMembers(read: (path: string) => Promise<string | null>): Promise<Map<string, string | undefined>> {
  const members = new Map<string, string | undefined>();
  const root = await read("pubspec.yaml");
  if (root === null) return members;
  for (const path of workspacePaths(root)) {
    const pubspec = await read(`${path}/pubspec.yaml`);
    const name = pubspec === null ? undefined : topLevelValue(pubspec, "name");
    if (pubspec !== null && name !== undefined) members.set(name, topLevelValue(pubspec, "version"));
  }
  return members;
}

/** Lines of `after` that are not in `before`, with their index, or null when a line of `before` is missing or altered. */
function addedLines(before: string[], after: string[]): number[] | null {
  const added: number[] = [];
  let b = 0;
  for (let a = 0; a < after.length; a++) {
    if (b < before.length && after[a] === before[b]) b++;
    else added.push(a);
  }
  return b === before.length ? added : null;
}

/**
 * Null when the change from `before` to `after` only adds dependencies on
 * workspace members; otherwise the reason it is refused.
 */
export function refusedDependencyChange(before: string, after: string, members: WorkspaceMembers): string | null {
  const beforeLines = before.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const afterLines = after.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const added = addedLines(beforeLines, afterLines);
  if (added === null) return "existing lines were changed or removed";
  const self = topLevelValue(before, "name");

  for (const index of added) {
    const line = afterLines[index] as string;
    if (isNoise(line)) continue;
    const entry = ENTRY.exec(line);
    if (!entry) return `not a plain \`name: version\` dependency line: ${line.trim()}`;
    const name = entry[1] as string;
    const value = scalar(entry[2] as string);

    let section: string | undefined;
    for (let i = index - 1; i >= 0 && section === undefined; i--) section = TOP_LEVEL_KEY.exec(afterLines[i] as string)?.[1];
    if (section === undefined || !DEPENDENCY_SECTIONS.has(section)) return `${name} was added outside dependencies and dev_dependencies`;

    if (!members.has(name)) return `${name} is not a package of this workspace`;
    if (name === self) return `${name} cannot depend on itself`;
    const version = members.get(name);
    if (value !== "any" && value !== version) return `${name} must be added as \`${name}: ${version ?? "any"}\``;

    // The same name must not already be an entry of this section.
    for (let i = index - 1; i >= 0 && !TOP_LEVEL_KEY.test(afterLines[i] as string); i--) {
      if (new RegExp(`^ {2}${name}:`).test(afterLines[i] as string)) return `${name} is already a dependency`;
    }
    for (let i = index + 1; i < afterLines.length && !TOP_LEVEL_KEY.test(afterLines[i] as string); i++) {
      if (new RegExp(`^ {2}${name}:`).test(afterLines[i] as string)) return `${name} is already a dependency`;
    }
  }
  return null;
}
