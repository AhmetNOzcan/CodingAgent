import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_COMMAND_ALLOWLIST, DEFAULT_PROTECTED_PATHS } from "../src/config.js";
import { isInside, relativeInside } from "../src/policy/paths.js";
import { ProtectedPaths } from "../src/policy/protected.js";
import { buildSandboxSettings } from "../src/policy/sandbox.js";
import { checkShellCommand } from "../src/policy/shell.js";
import { serviceSecretFiles } from "../src/service.js";
import { decideToolUse, type ToolPolicyContext } from "../src/policy/toolPolicy.js";

let root: string;
let worktree: string;
let outside: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "policy-test-")));
  worktree = join(root, "worktrees", "T-1");
  outside = join(root, "outside");
  mkdirSync(join(worktree, "packages", "core", "data", "lib"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(worktree, "packages", "core", "data", "lib", "a.dart"), "");
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(outside, join(worktree, "link-out"));
  symlinkSync(join(outside, "secret.txt"), join(worktree, "link-file"));
  symlinkSync(join(worktree, "packages"), join(worktree, "link-in"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("file path check", () => {
  it("accepts paths inside the worktree, relative or absolute", () => {
    expect(relativeInside(worktree, "packages/core/data/lib/a.dart")).toBe("packages/core/data/lib/a.dart");
    expect(isInside(worktree, join(worktree, "packages"))).toBe(true);
    expect(relativeInside(worktree, worktree)).toBe("");
  });

  it("accepts a file that does not exist yet", () => {
    expect(relativeInside(worktree, "packages/new_pkg/lib/new.dart")).toBe("packages/new_pkg/lib/new.dart");
  });

  it("resolves relative paths against the current directory", () => {
    const cwd = join(worktree, "packages", "core");
    expect(relativeInside(worktree, "data/lib/a.dart", cwd)).toBe("packages/core/data/lib/a.dart");
    expect(isInside(worktree, "../../..", cwd)).toBe(false);
  });

  it("refuses .. traversal", () => {
    expect(isInside(worktree, "../T-2/file")).toBe(false);
    expect(isInside(worktree, "packages/../../../outside/secret.txt")).toBe(false);
  });

  it("refuses absolute paths outside the worktree", () => {
    expect(isInside(worktree, "/etc/passwd")).toBe(false);
    expect(isInside(worktree, join(outside, "secret.txt"))).toBe(false);
    // A sibling whose name merely starts with the worktree's name is outside.
    expect(isInside(worktree, worktree + "-evil/file")).toBe(false);
  });

  it("refuses symlinks that lead outside, for existing and new files", () => {
    expect(isInside(worktree, "link-file")).toBe(false);
    expect(isInside(worktree, "link-out/secret.txt")).toBe(false);
    expect(isInside(worktree, "link-out/new-file.txt")).toBe(false);
  });

  it("follows symlinks that stay inside", () => {
    expect(relativeInside(worktree, "link-in/core/data/lib/a.dart")).toBe("packages/core/data/lib/a.dart");
  });
});

describe("shell command check", () => {
  const check = (command: string, cwd = worktree) => checkShellCommand(command, { worktree, cwd, allowlist: DEFAULT_COMMAND_ALLOWLIST });
  const reason = (command: string, cwd = worktree) => {
    const decision = check(command, cwd);
    return decision.allowed ? null : decision.reason;
  };

  it.each(DEFAULT_COMMAND_ALLOWLIST)("accepts the default command %s", (command) => {
    expect(check(command)).toEqual({ allowed: true });
  });

  it("accepts arguments after an allowed prefix", () => {
    expect(check("flutter test --no-pub test/foo_test.dart").allowed).toBe(true);
    expect(check("flutter test --no-pub --plain-name 'emits loading then ok'").allowed).toBe(true);
    expect(check("dart run build_runner build --delete-conflicting-outputs").allowed).toBe(true);
    expect(check("git diff --stat HEAD").allowed).toBe(true);
    expect(check("./tool/test.sh --no-junit").allowed).toBe(true);
  });

  it("accepts cd into a package followed by an allowed command", () => {
    expect(check("cd packages/core/data && dart run build_runner build").allowed).toBe(true);
    expect(check(`cd "${join(worktree, "packages/core/data")}" && dart test`).allowed).toBe(true);
    expect(check("cd 'packages/core' && dart analyze").allowed).toBe(true);
  });

  it("resolves a relative cd against the shell's current directory", () => {
    const nested = join(worktree, "packages", "core", "data");
    expect(check("cd lib && dart analyze", nested).allowed).toBe(true);
    expect(check("cd ../.. && dart analyze", nested).allowed).toBe(true);
    // Fine from the worktree root's child, but from here it climbs out.
    expect(reason("cd ../../../.. && dart analyze", nested)).toMatch(/outside the worktree/);
    expect(reason("cd .. && dart analyze", worktree)).toMatch(/outside the worktree/);
  });

  it("refuses cd to a directory outside the worktree, including through a symlink", () => {
    expect(reason("cd /tmp && dart analyze")).toMatch(/outside the worktree/);
    expect(reason("cd link-out && dart analyze")).toMatch(/outside the worktree/);
    expect(reason("cd packages/core")).toMatch(/cd is only allowed/);
  });

  it.each([
    ["git push"],
    ["git commit -m x"],
    ["git push origin HEAD"],
    ["curl https://example.com"],
    ["python3 -c 'print(1)'"],
    ["flutter pub get"],
    ["flutter pub get --offline --directory /tmp"],
    ["flutter pub add --offline http"],
    ["dart pub get --offline"],
    ["dart pub add http"],
    ["flutter test"],
    ["flutter test test/foo_test.dart"],
    ["flutter analyzer"],
    ["rm -rf ."],
    ["git"],
    ["dart run some_other_tool"],
  ])("refuses %s", (command) => {
    expect(check(command).allowed).toBe(false);
  });

  it("allows offline dependency resolution in exactly one form", () => {
    expect(check("flutter pub get --offline").allowed).toBe(true);
    expect(check("cd packages/core && flutter pub get --offline").allowed).toBe(true);
    expect(reason("flutter pub get --offline --directory /tmp")).toMatch(/exactly as `flutter pub get --offline`/);
    expect(reason("flutter pub get")).toMatch(/flutter pub get --offline/);
  });

  it("explains how to run tests and that dependencies are unavailable", () => {
    expect(reason("flutter test")).toMatch(/--no-pub/);
    expect(reason("flutter pub get")).toMatch(/not doable/);
  });

  it.each([
    ["flutter test --no-pub && curl https://example.com"],
    ["dart analyze; curl https://example.com"],
    ["dart analyze | tee out.txt"],
    ["git diff > /tmp/out.patch"],
    ["dart analyze < /etc/passwd"],
    ["git log $(whoami)"],
    ["git log `whoami`"],
    ["git status $HOME"],
    ["dart analyze &"],
    ["dart analyze\ncurl https://example.com"],
    ["cd packages && dart analyze && git push"],
    ["cd packages && cd /tmp && dart analyze"],
    ["cd $(pwd) && dart analyze"],
  ])("refuses chained or substituted form %s", (command) => {
    expect(check(command).allowed).toBe(false);
  });

  it("refuses git options that reach outside the repository", () => {
    expect(reason("git diff --no-index /dev/null /etc/passwd")).toMatch(/--no-index/);
    expect(reason("git diff --output=/tmp/x")).toMatch(/--output/);
    expect(reason("git log --output=/tmp/x")).toMatch(/--output/);
  });
});

describe("protected paths", () => {
  const protectedPaths = new ProtectedPaths(DEFAULT_PROTECTED_PATHS);

  it.each([
    ".azuredevops/unit-tests-pipeline.yml",
    ".azuredevops/scripts/review_pr.py",
    ".claude/settings.json",
    ".claude/skills/mason-feature/SKILL.md",
    "CLAUDE.md",
    "hooks/pre-commit",
    "tool/setup.sh",
    "analysis_options.yaml",
    "apps/trader_plus/android/fastlane/Fastfile",
    "apps/trader_plus/ios/Gemfile.lock",
    "apps/trader_plus/android/app/build.gradle.kts",
    "apps/trader_plus/android/build.gradle.kts",
    "apps/trader_plus/android/gradle.properties",
    "apps/trader_plus/ios/Runner.xcodeproj/project.pbxproj",
    "apps/trader_plus/ios/Runner/Runner.entitlements",
    "apps/trader_plus/android/app/src/prod/google-services.json",
    "apps/trader_plus/ios/config/dev/GoogleService-Info.plist",
    "apps/trader_plus/config/dev.json",
    "apps/trader_plus/scripts/flavorize.sh",
    "pubspec.yaml",
    "pubspec.lock",
    "packages/core/data/pubspec.yaml",
  ])("protects %s", (path) => {
    expect(protectedPaths.isProtected(path)).toBe(true);
  });

  it.each([
    "packages/core/data/lib/src/client.dart",
    "packages/core/formatting/analysis_options.yaml",
    "packages/features/cash/presentation/analysis_options.yaml",
    "apps/trader_plus/lib/main.dart",
    "apps/trader_plus/ios/Runner/Info.plist",
    "doc/CLAUDE.md",
    "packages/core/data/tool/gen.dart",
    "packages/x/hooks/use_thing.dart",
    "apps/trader_plus/pubspec.lock.bak",
    "README.md",
  ])("does not protect %s", (path) => {
    expect(protectedPaths.isProtected(path)).toBe(false);
  });

  it("reports which pattern matched and filters a list", () => {
    expect(protectedPaths.patternFor("./tool/setup.sh")).toBe("tool/**");
    expect(protectedPaths.filter(["lib/a.dart", "CLAUDE.md", "packages/a/pubspec.yaml"])).toEqual(["CLAUDE.md", "packages/a/pubspec.yaml"]);
  });
});

describe("tool policy", () => {
  const context = (): ToolPolicyContext => ({
    worktree,
    cwd: worktree,
    allowlist: DEFAULT_COMMAND_ALLOWLIST,
    protectedPaths: new ProtectedPaths(DEFAULT_PROTECTED_PATHS),
    serviceTools: ["mcp__service__ask_human"],
  });
  const reason = (tool: string, input: unknown) => {
    const decision = decideToolUse(tool, input, context());
    return decision.allow ? null : decision.reason;
  };

  it("allows reading and editing ordinary files in the worktree", () => {
    expect(reason("Read", { file_path: join(worktree, "packages/core/data/lib/a.dart") })).toBeNull();
    expect(reason("Edit", { file_path: "packages/core/data/lib/a.dart" })).toBeNull();
    expect(reason("Write", { file_path: join(worktree, "packages/core/data/lib/new.dart") })).toBeNull();
    expect(reason("Grep", { pattern: "foo" })).toBeNull();
    expect(reason("Glob", { pattern: "**/*.dart", path: "packages" })).toBeNull();
  });

  it("refuses file access outside the worktree", () => {
    expect(reason("Read", { file_path: "/etc/passwd" })).toMatch(/outside/);
    expect(reason("Read", { file_path: "link-file" })).toMatch(/outside/);
    expect(reason("Write", { file_path: join(outside, "x.txt") })).toMatch(/outside/);
    expect(reason("Grep", { pattern: "x", path: outside })).toMatch(/outside/);
  });

  it("refuses writes to protected paths but allows reading them", () => {
    expect(reason("Read", { file_path: join(worktree, "CLAUDE.md") })).toBeNull();
    expect(reason("Edit", { file_path: join(worktree, "CLAUDE.md") })).toMatch(/protected path/);
    expect(reason("Write", { file_path: "tool/new_script.sh" })).toMatch(/protected path \(tool\/\*\*\)/);
    expect(reason("Edit", { file_path: "packages/core/data/pubspec.yaml" })).toMatch(/not doable/);
    // Reached through a symlink that stays inside the worktree.
    expect(reason("Write", { file_path: "link-in/core/data/pubspec.yaml" })).toMatch(/protected path/);
  });

  it("lets an existing member manifest be edited, and nothing else about dependencies", () => {
    mkdirSync(join(worktree, "packages/home"), { recursive: true });
    writeFileSync(join(worktree, "packages/home/pubspec.yaml"), "name: home\n");
    writeFileSync(join(worktree, "packages/home/pubspec.lock"), "");
    writeFileSync(join(worktree, "pubspec.yaml"), "name: root\n");
    expect(reason("Edit", { file_path: "packages/home/pubspec.yaml" })).toBeNull();
    // Delivery decides whether the edit is an accepted one; these never are.
    expect(reason("Write", { file_path: "packages/new_package/pubspec.yaml" })).toMatch(/protected path/);
    expect(reason("Edit", { file_path: "pubspec.yaml" })).toMatch(/protected path/);
    expect(reason("Edit", { file_path: "packages/home/pubspec.lock" })).toBeNull();
    expect(reason("Edit", { file_path: "pubspec.lock" })).toMatch(/protected path/);
  });

  it("applies the shell policy to Bash and refuses background commands", () => {
    expect(reason("Bash", { command: "dart analyze" })).toBeNull();
    expect(reason("Bash", { command: "git push" })).toMatch(/allowlist/);
    expect(reason("Bash", { command: "dart analyze", run_in_background: true })).toMatch(/background/);
    expect(reason("Bash", {})).toMatch(/missing command/);
  });

  it("allows the service's own tool and refuses everything else", () => {
    expect(reason("mcp__service__ask_human", { question: "?" })).toBeNull();
    expect(reason("WebFetch", { url: "https://example.com" })).toMatch(/not available/);
    expect(reason("Agent", {})).toMatch(/not available/);
    expect(reason("SandboxNetworkAccess", { host: "example.com" })).toMatch(/not available/);
    expect(reason("mcp__other__tool", {})).toMatch(/not available/);
  });
});

describe("sandbox settings", () => {
  it("builds a fail-closed sandbox from configuration", () => {
    const settings = buildSandboxSettings(
      { writableDirs: ["/opt/flutter/bin/cache", "/home/agent/.pub-cache"], allowedHosts: [], denyRead: ["/srv/extra"] },
      ["/srv/agent/.env"],
      "/home/agent",
    );
    expect(settings).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      network: { allowedDomains: [], allowLocalBinding: true },
      filesystem: {
        allowWrite: ["/opt/flutter/bin/cache", "/home/agent/.pub-cache"],
        denyRead: ["/srv/agent/.env", "/home/agent/.ssh", "/home/agent/.aws", "/home/agent/.netrc", "/home/agent/.git-credentials", "/home/agent/.config/gh", "/home/agent/.azure", "/srv/extra"],
      },
    });
  });

  it("hides the service's and the dashboard's settings files, whether or not they exist", () => {
    // Neither file exists in this directory. Deny paths are only listed, never opened,
    // exactly like the credential locations in the home directory that are usually absent.
    const dir = join(root, "service-dir");
    const settings = buildSandboxSettings({ writableDirs: [], allowedHosts: [], denyRead: [] }, serviceSecretFiles(dir), "/home/agent");
    expect(settings.filesystem?.denyRead?.slice(0, 2)).toEqual([join(dir, ".env"), join(dir, ".env.dashboard")]);
  });

  it("passes configured hosts through and never enables unsandboxed commands", () => {
    const settings = buildSandboxSettings({ writableDirs: [], allowedHosts: ["pub.dev"], denyRead: [] }, [], "/home/agent");
    expect(settings.network?.allowedDomains).toEqual(["pub.dev"]);
    expect(settings.allowUnsandboxedCommands).toBe(false);
    expect(settings.failIfUnavailable).toBe(true);
  });
});
