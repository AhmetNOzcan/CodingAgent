import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitArguments, gitEnvironment } from "../src/workspace/git.js";
import { Mutex } from "../src/workspace/mutex.js";
import { PreparationError, Workspace } from "../src/workspace/workspace.js";

let root: string;
let origin: string;
let clone: string;
let worktreeDir: string;
let flutterStub: string;

/** Plain git for building fixtures; the code under test uses its own runner. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function workspace(over: Partial<ConstructorParameters<typeof Workspace>[0]> = {}): Workspace {
  return new Workspace({ repoPath: clone, worktreeDir, baseBranch: "main", botName: "AI Coding Agent", botEmail: "bot@example.invalid", flutterBin: flutterStub, ...over });
}

/** Writes the stub that stands in for `flutter`; `body` runs in the worktree. */
function stubFlutter(body: string): void {
  writeFileSync(flutterStub, `#!/bin/sh\n${body}\n`);
  chmodSync(flutterStub, 0o755);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "workspace-test-")));
  origin = join(root, "origin.git");
  clone = join(root, "clone");
  worktreeDir = join(root, "worktrees");
  flutterStub = join(root, "flutter-stub");
  stubFlutter("exit 0");

  const seed = join(root, "seed");
  mkdirSync(seed);
  git(seed, "init", "--quiet");
  writeFileSync(join(seed, "pubspec.lock"), "lock v1\n");
  writeFileSync(join(seed, "README.md"), "hello\n");
  mkdirSync(join(seed, "lib"));
  writeFileSync(join(seed, "lib", "a.dart"), "// a\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "initial");
  git(root, "clone", "--quiet", "--bare", seed, origin);
  git(root, "clone", "--quiet", origin, clone);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Adds a commit to a branch on the remote, as another developer or a pipeline would. */
function commitOnRemote(branch: string, file: string, content: string, from = "main"): void {
  const other = join(root, `other-${Math.random().toString(36).slice(2)}`);
  git(root, "clone", "--quiet", origin, other);
  try {
    git(other, "checkout", "--quiet", "-B", branch, `origin/${branch}`);
  } catch {
    git(other, "checkout", "--quiet", "-B", branch, `origin/${from}`);
  }
  writeFileSync(join(other, file), content);
  git(other, "add", ".");
  git(other, "commit", "--quiet", "-m", `change ${file}`);
  git(other, "push", "--quiet", "origin", branch);
}

describe("worktree creation and removal", () => {
  it("creates a worktree on a new branch from the latest base branch", async () => {
    commitOnRemote("main", "NEW.md", "new on main\n");
    const ws = workspace();
    const result = await ws.create("T-1", "ai/T-1");
    expect(result).toEqual({ path: join(worktreeDir, "T-1"), reused: false, fromExistingBranch: false });
    expect(git(result.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("ai/T-1");
    expect(readFileSync(join(result.path, "NEW.md"), "utf8")).toBe("new on main\n");
  });

  it("resets the clone's own checkout to the base branch, discarding anything left there", async () => {
    writeFileSync(join(clone, "README.md"), "tampered\n");
    commitOnRemote("main", "NEW.md", "new on main\n");
    await workspace().create("T-1", "ai/T-1");
    expect(readFileSync(join(clone, "README.md"), "utf8")).toBe("hello\n");
    expect(existsSync(join(clone, "NEW.md"))).toBe(true);
  });

  it("continues from the remote branch when it exists, including commits others pushed", async () => {
    commitOnRemote("ai/T-1", "lib/earlier.dart", "// earlier agent work\n");
    commitOnRemote("ai/T-1", "lib/from_pipeline.dart", "// merged by a pipeline\n");
    const result = await workspace().create("T-1", "ai/T-1");
    expect(result.fromExistingBranch).toBe(true);
    expect(existsSync(join(result.path, "lib", "earlier.dart"))).toBe(true);
    expect(existsSync(join(result.path, "lib", "from_pipeline.dart"))).toBe(true);
  });

  it("starts clean when a stale local branch exists but the remote branch does not", async () => {
    const ws = workspace();
    const first = await ws.create("T-1", "ai/T-1");
    writeFileSync(join(first.path, "lib", "stale.dart"), "// never pushed\n");
    await ws.commit(first.path, ["lib/stale.dart"], "T-1: stale");
    await ws.remove("T-1");
    const second = await ws.create("T-1", "ai/T-1");
    expect(second.fromExistingBranch).toBe(false);
    expect(existsSync(join(second.path, "lib", "stale.dart"))).toBe(false);
  });

  it("reuses an existing worktree with its uncommitted changes", async () => {
    const ws = workspace();
    const first = await ws.create("T-1", "ai/T-1");
    writeFileSync(join(first.path, "lib", "wip.dart"), "// in progress\n");
    const again = await workspace().create("T-1", "ai/T-1");
    expect(again.reused).toBe(true);
    expect(existsSync(join(again.path, "lib", "wip.dart"))).toBe(true);
  });

  it("keeps parallel tickets isolated", async () => {
    const ws = workspace();
    const [a, b] = await Promise.all([ws.create("T-1", "ai/T-1"), ws.create("T-2", "ai/T-2")]);
    writeFileSync(join(a.path, "lib", "only_a.dart"), "");
    expect(existsSync(join(b.path, "lib", "only_a.dart"))).toBe(false);
  });

  it("removes the worktree and keeps the branch", async () => {
    const ws = workspace();
    const created = await ws.create("T-1", "ai/T-1");
    await ws.remove("T-1");
    expect(existsSync(created.path)).toBe(false);
    expect(git(clone, "branch", "--list", "ai/T-1")).toContain("ai/T-1");
    await ws.remove("T-1"); // removing twice is harmless
  });
});

describe("git mutex", () => {
  it("runs many worktree creations concurrently without a lock error", async () => {
    const ws = workspace();
    const keys = Array.from({ length: 6 }, (_, i) => `T-${i}`);
    const results = await Promise.all(keys.map((key) => ws.create(key, `ai/${key}`)));
    expect(results.every((r) => existsSync(join(r.path, "README.md")))).toBe(true);
    await Promise.all(keys.map((key) => ws.remove(key)));
    expect(git(clone, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("runs sections one at a time and survives a failing section", async () => {
    const mutex = new Mutex();
    const events: string[] = [];
    const section = (name: string, fail = false) => async () => {
      events.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, 5));
      events.push(`end ${name}`);
      if (fail) throw new Error(name);
    };
    const results = await Promise.allSettled([mutex.run(section("a")), mutex.run(section("b", true)), mutex.run(section("c"))]);
    expect(events).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });
});

describe("workspace preparation", () => {
  it("succeeds and records nothing when the fetch changes no file", async () => {
    stubFlutter('[ "$1 $2" = "pub get" ] || exit 9\nexit 0');
    const ws = workspace();
    const { path } = await ws.create("T-1", "ai/T-1");
    expect(await ws.prepare(path)).toEqual({});
    expect(await ws.changedFiles(path)).toEqual([]);
  });

  it("fails with the tool's output", async () => {
    stubFlutter('echo "Because app depends on missing any, version solving failed." >&2\nexit 66');
    const ws = workspace();
    const { path } = await ws.create("T-1", "ai/T-1");
    const error = await ws.prepare(path).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PreparationError);
    expect((error as PreparationError).output).toContain("version solving failed");
  });

  it("fails cleanly when the executable does not exist", async () => {
    const ws = workspace({ flutterBin: join(root, "no-such-flutter") });
    const { path } = await ws.create("T-1", "ai/T-1");
    await expect(ws.prepare(path)).rejects.toBeInstanceOf(PreparationError);
  });

  it("records a tracked file the fetch modified, outside the agent's reach", async () => {
    stubFlutter('echo "lock v2" > pubspec.lock');
    const ws = workspace();
    const { path } = await ws.create("T-1", "ai/T-1");
    const record = await ws.prepare(path);
    expect(Object.keys(record)).toEqual(["pubspec.lock"]);
    expect(await ws.preparationRecord(path)).toEqual(record);
    // Nothing was written into the worktree itself to hold the record.
    expect(git(path, "status", "--porcelain").trim()).toBe("M pubspec.lock");
  });
});

describe("changes, commit, and push", () => {
  async function prepared(): Promise<{ ws: Workspace; path: string }> {
    stubFlutter('echo "lock v2" > pubspec.lock');
    const ws = workspace();
    const { path } = await ws.create("T-1", "ai/T-1");
    await ws.prepare(path);
    return { ws, path };
  }

  it("lists the agent's changes and leaves out files changed only by preparation", async () => {
    const { ws, path } = await prepared();
    expect(await ws.changedFiles(path)).toEqual([]);
    writeFileSync(join(path, "lib", "a.dart"), "// changed\n");
    writeFileSync(join(path, "lib", "new.dart"), "// new\n");
    rmSync(join(path, "README.md"));
    expect(await ws.changedFiles(path)).toEqual(["README.md", "lib/a.dart", "lib/new.dart"]);
  });

  it("includes a preparation-changed file once the agent changes it further", async () => {
    const { ws, path } = await prepared();
    writeFileSync(join(path, "pubspec.lock"), "lock v3 by agent\n");
    expect(await ws.changedFiles(path)).toEqual(["pubspec.lock"]);
  });

  it("commits as the bot only what the agent changed", async () => {
    const { ws, path } = await prepared();
    writeFileSync(join(path, "lib", "a.dart"), "// changed\n");
    rmSync(join(path, "README.md"));
    const sha = await ws.commit(path, await ws.changedFiles(path), "T-1: change a");
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(path, "log", "-1", "--format=%an <%ae> %s").trim()).toBe("AI Coding Agent <bot@example.invalid> T-1: change a");
    expect(git(path, "show", "--name-status", "--format=", "HEAD").trim().split("\n").sort()).toEqual(["D\tREADME.md", "M\tlib/a.dart"]);
    // The lock file stays modified in the worktree and out of the commit.
    expect(git(path, "status", "--porcelain").trim()).toBe("M pubspec.lock");
  });

  it("returns null when there is nothing to commit", async () => {
    const { ws, path } = await prepared();
    expect(await ws.commit(path, await ws.changedFiles(path), "T-1: nothing")).toBeNull();
    expect(git(path, "log", "--format=%s").trim()).toBe("initial");
  });

  it("does not run hooks planted in the clone on commit or push", async () => {
    const { ws, path } = await prepared();
    const marker = join(root, "hook-ran");
    const hooks = join(clone, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    for (const hook of ["pre-commit", "commit-msg", "post-commit", "pre-push"]) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
      chmodSync(join(hooks, hook), 0o755);
    }
    writeFileSync(join(path, "lib", "a.dart"), "// changed\n");
    await ws.commit(path, await ws.changedFiles(path), "T-1: change a");
    await ws.push(path, "ai/T-1");
    expect(existsSync(marker)).toBe(false);
    expect(git(origin, "log", "-1", "--format=%s", "ai/T-1").trim()).toBe("T-1: change a");
  });

  it("reports unpushed commits before a push and none after", async () => {
    const { ws, path } = await prepared();
    expect(await ws.hasUnpushedCommits(path, "ai/T-1")).toBe(false);
    writeFileSync(join(path, "lib", "a.dart"), "// changed\n");
    await ws.commit(path, ["lib/a.dart"], "T-1: change a");
    expect(await ws.hasUnpushedCommits(path, "ai/T-1")).toBe(true);
    await ws.push(path, "ai/T-1");
    expect(await ws.hasUnpushedCommits(path, "ai/T-1")).toBe(false);
  });

  it("writes no credential to git configuration and keeps the token off the command line", async () => {
    const token = "s3cr3t-pat-value";
    stubFlutter("exit 0");
    const ws = workspace({ token });
    const { path } = await ws.create("T-1", "ai/T-1");
    writeFileSync(join(path, "lib", "a.dart"), "// changed\n");
    await ws.commit(path, ["lib/a.dart"], "T-1: change a");
    await ws.push(path, "ai/T-1");

    const encoded = Buffer.from(`:${token}`).toString("base64");
    for (const file of [join(clone, ".git", "config"), join(clone, ".git", "worktrees", "T-1", "config.worktree")]) {
      if (!existsSync(file)) continue;
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain(token);
      expect(text).not.toContain(encoded);
      expect(text.toLowerCase()).not.toContain("extraheader");
    }
    const argv = gitArguments(["push", "origin", "ai/T-1:refs/heads/ai/T-1"]).join(" ");
    expect(argv).not.toContain(token);
    expect(argv).not.toContain(encoded);
    expect(argv).toContain("core.hooksPath=/dev/null");
  });
});

describe("git environment", () => {
  it("is scrubbed and carries the token only as configuration variables", () => {
    process.env.SOME_SECRET_FOR_TEST = "leak";
    try {
      const env = gitEnvironment("pat");
      expect(env.SOME_SECRET_FOR_TEST).toBeUndefined();
      expect(env.HOME).toBeUndefined();
      expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(env.GIT_CONFIG_KEY_0).toBe("http.extraheader");
      expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${Buffer.from(":pat").toString("base64")}`);
      expect(env.GIT_CONFIG_KEY_1).toBe("credential.helper");
      expect(gitEnvironment().GIT_CONFIG_COUNT).toBeUndefined();
    } finally {
      delete process.env.SOME_SECRET_FOR_TEST;
    }
  });
});
