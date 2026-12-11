import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Resolves symlinks in as much of the path as exists. A file that is about to
 * be created has no real path yet, so its nearest existing ancestor is
 * resolved and the rest is appended.
 */
export function realpathLenient(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(realpathLenient(parent), basename(absolute));
  }
}

/**
 * Where `path` really points when used from `cwd`, relative to `root`;
 * null when that is outside `root`. Symlinks are followed, so a link inside
 * the root that points outside is reported as outside.
 */
export function relativeInside(root: string, path: string, cwd: string = root): string | null {
  const realRoot = realpathLenient(root);
  const target = realpathLenient(isAbsolute(path) ? path : resolve(cwd, path));
  const rel = relative(realRoot, target);
  if (rel === "") return "";
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

export function isInside(root: string, path: string, cwd: string = root): boolean {
  return relativeInside(root, path, cwd) !== null;
}
