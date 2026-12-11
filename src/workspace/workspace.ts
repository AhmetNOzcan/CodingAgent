import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { GitError, runGit } from "./git.js";
import { Mutex } from "./mutex.js";

export interface WorkspaceOptions {
  /** The service's dedicated clone. Its own checkout is never worked in. */
  repoPath: string;
  /** Parent directory of the per-ticket worktrees. */
  worktreeDir: string;
  baseBranch: string;
  botName: string;
  botEmail: string;
  flutterBin: string;
  /** Token for fetch and push; omitted in tests against a local remote. */
  token?: string;
  remote?: string;
}

export class PreparationError extends Error {
  constructor(readonly output: string) {
    super(`Workspace preparation failed:\n${output.trim().slice(-4000)}`);
    this.name = "PreparationError";
  }
}

/** Files that workspace preparation changed, with a hash of their content afterwards ("deleted" if removed). */
export type PreparationRecord = Record<string, string>;

const RECORD_FILE = "agent-preparation.json";

function hashFile(path: string): string {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return "deleted";
  }
}

/** Parses `git status --porcelain -z` into the paths it mentions (both sides of a rename). */
function parseStatus(output: string): string[] {
  const paths: string[] = [];
  const entries = output.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i] as string;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    paths.push(entry.slice(3));
    // A rename or copy is followed by its original path as a separate entry.
    if (status.includes("R") || status.includes("C")) {
      const original = entries[++i];
      if (original) paths.push(original);
    }
  }
  return [...new Set(paths)];
}

/** Runs a command with standard input closed and returns its combined output and exit code. */
export function runCommand(command: string, args: readonly string[], cwd: string, env?: Record<string, string>): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], { cwd, env: env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", (err) => resolve({ code: null, output: `${output}\n${err.message}` }));
    child.on("close", (code) => resolve({ code, output }));
  });
}

/** Creates, prepares, inspects, and removes per-ticket worktrees of the shared clone. */
export class Workspace {
  /** Serialises git operations that touch the shared clone. */
  private readonly lock = new Mutex();
  private readonly remote: string;

  constructor(private readonly options: WorkspaceOptions) {
    this.remote = options.remote ?? "origin";
  }

  pathFor(ticketKey: string): string {
    return join(this.options.worktreeDir, ticketKey);
  }

  private git(args: readonly string[], cwd: string = this.options.repoPath, withToken = false): Promise<string> {
    return runGit(args, { cwd, ...(withToken && this.options.token ? { token: this.options.token } : {}) });
  }

  private async refExists(ref: string): Promise<boolean> {
    try {
      await this.git(["rev-parse", "--verify", "--quiet", ref]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Gives the ticket its worktree. A worktree left from before a restart is
   * reused as it is. Otherwise the clone is fetched, its own checkout is reset
   * to the base branch (it is the agent's trusted configuration root), and a
   * worktree is created from the ticket's remote branch if there is one, or
   * from the base branch.
   */
  async create(ticketKey: string, branch: string): Promise<{ path: string; reused: boolean; fromExistingBranch: boolean }> {
    const path = this.pathFor(ticketKey);
    return this.lock.run(async () => {
      if (existsSync(join(path, ".git"))) return { path, reused: true, fromExistingBranch: false };

      const base = this.options.baseBranch;
      await this.git(["fetch", "--prune", this.remote], this.options.repoPath, true);
      await this.git(["checkout", "--force", "-B", base, `${this.remote}/${base}`]);
      await this.git(["worktree", "prune"]);
      await mkdir(this.options.worktreeDir, { recursive: true });

      const remoteBranch = `refs/remotes/${this.remote}/${branch}`;
      const fromExistingBranch = await this.refExists(remoteBranch);
      const start = fromExistingBranch ? remoteBranch : `refs/remotes/${this.remote}/${base}`;
      // -B: a local branch left by an earlier attempt is reset to the starting point.
      await this.git(["worktree", "add", "--force", "-B", branch, path, start]);
      return { path, reused: false, fromExistingBranch };
    });
  }

  /** Removes the ticket's worktree. The branch is kept. */
  async remove(ticketKey: string): Promise<void> {
    const path = this.pathFor(ticketKey);
    await this.lock.run(async () => {
      if (existsSync(path)) await this.git(["worktree", "remove", "--force", path]);
      await this.git(["worktree", "prune"]);
    });
  }

  private async recordPath(worktree: string): Promise<string> {
    // Kept in the worktree's git directory, which lives in the clone: outside
    // what the sandbox lets the agent write, and removed with the worktree.
    const gitDir = (await this.git(["rev-parse", "--absolute-git-dir"], worktree)).trim();
    return join(gitDir, RECORD_FILE);
  }

  /** Paths that differ from the last commit, including untracked files that are not ignored. */
  private async dirtyPaths(worktree: string): Promise<string[]> {
    return parseStatus(await this.git(["status", "--porcelain", "-z", "--untracked-files=all"], worktree));
  }

  /**
   * Fetches dependencies and records which files that changed, so they are
   * not mistaken for the agent's work later. Throws PreparationError when the
   * fetch fails.
   */
  async prepare(worktree: string): Promise<PreparationRecord> {
    const result = await runCommand(this.options.flutterBin, ["pub", "get"], worktree);
    if (result.code !== 0) throw new PreparationError(result.output);
    const record: PreparationRecord = {};
    for (const path of await this.dirtyPaths(worktree)) record[path] = hashFile(join(worktree, path));
    writeFileSync(await this.recordPath(worktree), JSON.stringify(record, null, 2));
    return record;
  }

  /**
   * Resolves dependencies again without fetching anything, after an accepted
   * `pubspec.yaml` change. Files this changes join the preparation record, so
   * they are not taken for the agent's work. Returns the output on failure.
   */
  async refreshDependencies(worktree: string): Promise<{ ok: true } | { ok: false; output: string }> {
    const hashes = async (): Promise<Map<string, string>> => new Map((await this.dirtyPaths(worktree)).map((path) => [path, hashFile(join(worktree, path))]));
    const before = await hashes();
    const result = await runCommand(this.options.flutterBin, ["pub", "get", "--offline"], worktree);
    if (result.code !== 0) return { ok: false, output: result.output };
    const record = await this.preparationRecord(worktree);
    for (const [path, hash] of await hashes()) if (before.get(path) !== hash) record[path] = hash;
    writeFileSync(await this.recordPath(worktree), JSON.stringify(record, null, 2));
    return { ok: true };
  }

  /** A file's content at the worktree's last commit, or null when it is not in that commit. */
  async fileAtHead(worktree: string, path: string): Promise<string | null> {
    try {
      return await this.git(["show", `HEAD:${path}`], worktree);
    } catch {
      return null;
    }
  }

  async preparationRecord(worktree: string): Promise<PreparationRecord> {
    try {
      return JSON.parse(readFileSync(await this.recordPath(worktree), "utf8")) as PreparationRecord;
    } catch {
      return {};
    }
  }

  /**
   * The agent's uncommitted changes: every path that differs from the last
   * commit, except files preparation changed whose content is still exactly
   * what preparation left.
   */
  async changedFiles(worktree: string): Promise<string[]> {
    const record = await this.preparationRecord(worktree);
    const dirty = await this.dirtyPaths(worktree);
    return dirty.filter((path) => record[path] === undefined || record[path] !== hashFile(join(worktree, path))).sort();
  }

  /** True when preparation completed in this worktree. */
  async isPrepared(worktree: string): Promise<boolean> {
    return existsSync(await this.recordPath(worktree));
  }

  /** What the branch changes relative to the base branch, plus uncommitted and new files; for a seeded session. */
  async diff(worktree: string): Promise<string> {
    const base = `refs/remotes/${this.remote}/${this.options.baseBranch}`;
    const committed = await this.git(["diff", `${base}...HEAD`], worktree);
    const uncommitted = await this.git(["diff", "HEAD"], worktree);
    const untracked = (await this.git(["ls-files", "--others", "--exclude-standard"], worktree)).trim();
    return [committed.trim(), uncommitted.trim(), untracked === "" ? "" : `New files not yet tracked:\n${untracked}`].filter((part) => part !== "").join("\n\n");
  }

  /** Commits exactly `files` as the bot. Returns the commit id, or null when there is nothing to commit. */
  async commit(worktree: string, files: readonly string[], message: string): Promise<string | null> {
    if (files.length === 0) return null;
    await this.git(["add", "--all", "--", ...files], worktree);
    try {
      await this.git(["diff", "--cached", "--quiet"], worktree);
      return null; // nothing staged
    } catch (err) {
      if (!(err instanceof GitError) || err.exitCode !== 1) throw err;
    }
    await this.git(["-c", `user.name=${this.options.botName}`, "-c", `user.email=${this.options.botEmail}`, "commit", "--quiet", "-m", message], worktree);
    return (await this.git(["rev-parse", "HEAD"], worktree)).trim();
  }

  /** Pushes the ticket's branch. Never forces. */
  async push(worktree: string, branch: string): Promise<void> {
    await this.lock.run(() => this.git(["push", this.remote, `${branch}:refs/heads/${branch}`], worktree, true));
  }

  /** True when the branch has commits that are not on the remote yet, or does not exist there. */
  async hasUnpushedCommits(worktree: string, branch: string): Promise<boolean> {
    const remoteBranch = `refs/remotes/${this.remote}/${branch}`;
    const reference = (await this.refExists(remoteBranch)) ? remoteBranch : `refs/remotes/${this.remote}/${this.options.baseBranch}`;
    return Number((await this.git(["rev-list", "--count", `${reference}..HEAD`], worktree)).trim()) > 0;
  }
}
