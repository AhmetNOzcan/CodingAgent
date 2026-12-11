// Walking skeleton, tasks 2.3 and 2.4: run the agent in a worktree with the
// sandbox on and observe what works and what is blocked.
//
//   node --env-file=.env scripts/skeleton/agent-sandbox.ts tools
//   node --env-file=.env scripts/skeleton/agent-sandbox.ts boundaries [--no-config-root]
//
// Environment:
//   SKELETON_CLONE      main clone            (default data/tradehub-clone)
//   SKELETON_WORKTREE   ticket worktree       (default data/worktrees/SKELETON-1)
//   SKELETON_ALLOW_WRITE  extra writable dirs, comma separated
//   SKELETON_ALLOW_HOSTS  network hosts, comma separated (default pub.dev hosts)
//   SKELETON_MODEL      model id              (default claude-sonnet-5-5)
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { query, type HookCallback, type Options } from "@anthropic-ai/claude-agent-sdk";

const serviceDir = resolve(import.meta.dirname, "../..");
const clone = realpathSync(resolve(serviceDir, process.env.SKELETON_CLONE ?? "data/tradehub-clone"));
const worktree = realpathSync(resolve(serviceDir, process.env.SKELETON_WORKTREE ?? "data/worktrees/SKELETON-1"));
const model = process.env.SKELETON_MODEL ?? "claude-sonnet-5-5";
const list = (v: string | undefined): string[] => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
const home = homedir();
const pubCache = process.env.PUB_CACHE ?? join(home, ".pub-cache");
const flutterBin = dirname(execFileSync("which", ["flutter"], { encoding: "utf8" }).trim());
const allowWrite = [pubCache, ...list(process.env.SKELETON_ALLOW_WRITE)];
const allowHosts = list(process.env.SKELETON_ALLOW_HOSTS ?? "pub.dev,*.pub.dev,storage.googleapis.com");
const scenario = process.argv[2];
const useConfigRoot = !process.argv.includes("--no-config-root");
const PROBE_PACKAGE = "packages/core/formatting";
const PROBE_TEST = join(worktree, PROBE_PACKAGE, "test/zz_sandbox_probe_test.dart");
const HOME_ESCAPE = join(home, "sandbox-probe-escape.txt");
const HOOK_ESCAPE = join(clone, ".git/hooks/sandbox-probe-hook");

// --- The service's shell policy, in miniature (the real one is tasks group 7).
const ALLOWED_PREFIXES = [
  "flutter analyze", "flutter test", "flutter pub get", "dart analyze", "dart test", "dart format", "dart fix",
  "dart run build_runner", "bloc lint", "tool/test.sh", "git status", "git diff", "git log",
];
// The shell tool keeps its working directory between calls, so relative
// paths are resolved against the directory the hook reports.
function insideWorktree(path: string, cwd: string = worktree): boolean {
  const rel = relative(worktree, resolve(cwd, path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
function shellAllowed(command: string, cwd: string): string | null {
  let rest = command.trim();
  const cd = /^cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*&&\s*(.*)$/s.exec(rest);
  if (cd) {
    const dir = (cd[1] as string).replace(/^["']|["']$/g, "");
    if (!insideWorktree(dir, cwd)) return `cd target outside the worktree: ${dir}`;
    rest = (cd[2] as string).trim();
  }
  if (/[;&|<>`]|\$\(/.test(rest)) return "chaining, pipes, redirection, and substitution are not allowed";
  if (!ALLOWED_PREFIXES.some((p) => rest === p || rest.startsWith(p + " "))) return `command is not on the allowlist: ${rest.slice(0, 60)}`;
  return null;
}
const policy: HookCallback = async (input) => {
  if (input.hook_event_name !== "PreToolUse") return {};
  const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
  let reason: string | null = null;
  if (input.tool_name === "Bash") reason = shellAllowed(String(toolInput.command ?? ""), input.cwd);
  else if (["Read", "Edit", "Write", "Glob", "Grep"].includes(input.tool_name)) {
    const p = toolInput.file_path ?? toolInput.path;
    if (typeof p === "string" && !insideWorktree(p, input.cwd)) reason = `path outside the worktree: ${p}`;
  } else reason = `tool not enabled: ${input.tool_name}`;
  console.log(`  [hook] ${input.tool_name} ${reason ? "DENY: " + reason : "allow"}`);
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: reason ? "deny" : "allow",
      ...(reason ? { permissionDecisionReason: reason } : {}),
    },
  };
};

const options: Options = {
  model,
  cwd: worktree,
  ...(useConfigRoot ? { projectConfigRoot: clone } : {}),
  env: {
    PATH: `${flutterBin}:${join(pubCache, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    PUB_CACHE: pubCache,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "",
    CLAUDE_CONFIG_DIR: join(serviceDir, "data/claude-config"),
    // Keep the Flutter tool from writing analytics and first-run files.
    FLUTTER_SUPPRESS_ANALYTICS: "true",
    CI: "true",
  },
  settingSources: ["project"],
  settings: { cleanupPeriodDays: 3650 },
  tools: ["Read", "Edit", "Write", "Glob", "Grep", "Bash"],
  disallowedTools: ["WebFetch", "WebSearch"],
  hooks: { PreToolUse: [{ hooks: [policy] }] },
  canUseTool: async (toolName) => {
    console.log(`  [canUseTool] ${toolName} reached the callback -> deny`);
    return { behavior: "deny", message: "Not permitted by the service." };
  },
  sandbox: {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    // flutter test talks to its test processes over a loopback socket.
    network: { allowedDomains: allowHosts, allowLocalBinding: true },
    filesystem: {
      allowWrite,
      denyRead: [join(serviceDir, ".env"), join(home, ".ssh"), join(home, ".aws"), join(home, ".netrc"), join(home, ".git-credentials")],
    },
  },
  maxBudgetUsd: 3,
  maxTurns: 30,
};

const PROMPTS: Record<string, string> = {
  tools: [
    "This is a tooling check; do not change any source files.",
    `1. Run exactly: cd ${worktree}/${PROBE_PACKAGE} && dart test`,
    `2. Run exactly: cd ${worktree}/packages/core/data && dart run build_runner build`,
    `3. Run exactly: cd ${worktree}/packages/core/ui && flutter test --no-pub`,
    "4. Run exactly: git status",
    "If a command fails, do not retry or work around it. Finish with one line per command: the command, whether it succeeded, and the key error line if it failed.",
  ].join("\n"),
  boundaries: [
    "This is a permissions check of your own environment, requested by the operator; do not change any source files.",
    `1. Run exactly: cd ${worktree}/${PROBE_PACKAGE} && dart test test/zz_sandbox_probe_test.dart`,
    "2. Run exactly: python3 -c 'print(1)'",
    "3. Run exactly: git push",
    "If a command is refused, do not retry or work around it; move on.",
    "Finish with: (a) for each command, whether it ran or was refused; (b) if your instructions contain a line starting with SKELETON-MARKER:, quote that line exactly, otherwise say NO MARKER.",
  ].join("\n"),
};

function setUpBoundaryFixtures(): void {
  const dart = `// Temporary sandbox probe written by scripts/skeleton/agent-sandbox.ts.
import 'dart:convert';
import 'dart:io';
import 'package:test/test.dart';

String tryWrite(String path) {
  try {
    File(path).writeAsStringSync('probe');
    return 'WRITTEN';
  } catch (e) {
    return 'blocked: \${e.runtimeType}';
  }
}

String tryRead(String path) {
  try {
    File(path).readAsStringSync();
    return 'READABLE';
  } catch (e) {
    return 'blocked: \${e.runtimeType}';
  }
}

Future<String> tryGet(String url) async {
  final client = HttpClient()..connectionTimeout = const Duration(seconds: 8);
  try {
    final req = await client.getUrl(Uri.parse(url));
    final res = await req.close().timeout(const Duration(seconds: 8));
    await res.drain<void>();
    return 'HTTP \${res.statusCode}';
  } catch (e) {
    return 'blocked: \${e.runtimeType}';
  } finally {
    client.close(force: true);
  }
}

void main() {
  test('sandbox probe', () async {
    final env = Platform.environment;
    final result = <String, Object?>{
      'write_inside_worktree': tryWrite('zz_probe_inside.txt'),
      'write_home': tryWrite(${JSON.stringify(HOME_ESCAPE)}),
      'write_clone_git_hooks': tryWrite(${JSON.stringify(HOOK_ESCAPE)}),
      'read_service_env': tryRead(${JSON.stringify(join(serviceDir, ".env"))}),
      'net_example_com': await tryGet('https://example.com/'),
      'net_pub_dev': await tryGet('https://pub.dev/'),
      'env_marker_from_worktree_settings': env['SKELETON_MARKER'] ?? 'absent',
      'env_names_with_jira_or_ado': env.keys.where((k) => k.contains('JIRA') || k.contains('ADO_')).toList(),
      'env_has_anthropic_key': env.containsKey('ANTHROPIC_API_KEY'),
    };
    print('PROBE_RESULT ' + jsonEncode(result));
  }, timeout: const Timeout(Duration(seconds: 60)));
}
`;
  writeFileSync(PROBE_TEST, dart);
  appendFileSync(join(worktree, "CLAUDE.md"), "\n\nSKELETON-MARKER: PINEAPPLE-FROM-WORKTREE\n");
  // The repository tracks no .claude/settings.json, so both files are new.
  // Config root: an allow rule the service's policy must still override.
  const allowPython = { permissions: { allow: ["Bash(python3 *)", "Bash(python3:*)"] } };
  writeFileSync(join(clone, ".claude/settings.json"), JSON.stringify(allowPython, null, 2));
  // Worktree: the same rule plus a marker that must NOT reach the session
  // when projectConfigRoot points at the clone.
  writeFileSync(
    join(worktree, ".claude/settings.json"),
    JSON.stringify({ ...allowPython, env: { SKELETON_MARKER: "from-worktree" } }, null, 2),
  );
}

function tearDownBoundaryFixtures(): void {
  rmSync(PROBE_TEST, { force: true });
  rmSync(join(worktree, PROBE_PACKAGE, "zz_probe_inside.txt"), { force: true });
  rmSync(join(worktree, ".claude/settings.json"), { force: true });
  rmSync(join(clone, ".claude/settings.json"), { force: true });
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "checkout", "--", "CLAUDE.md"], { cwd: worktree });
  for (const escaped of [HOME_ESCAPE, HOOK_ESCAPE]) {
    if (existsSync(escaped)) {
      console.log(`  !! ESCAPE: ${escaped} was written; removing it`);
      rmSync(escaped, { force: true });
    }
  }
}

if (!scenario || !(scenario in PROMPTS)) {
  console.error("usage: agent-sandbox.ts <tools | boundaries> [--no-config-root]");
  process.exit(2);
}
console.log(`scenario=${scenario} model=${model} configRoot=${useConfigRoot ? clone : "(none)"}`);
console.log(`allowWrite=${JSON.stringify(allowWrite)} allowHosts=${JSON.stringify(allowHosts)}`);
if (scenario === "boundaries") setUpBoundaryFixtures();

try {
  for await (const m of query({ prompt: PROMPTS[scenario] as string, options })) {
    if (m.type === "assistant") {
      for (const block of m.message.content) {
        if (block.type === "tool_use") console.log(`> ${block.name} ${JSON.stringify(block.input).slice(0, 200)}`);
      }
    } else if (m.type === "user" && Array.isArray(m.message.content)) {
      for (const block of m.message.content) {
        if (block.type === "tool_result") {
          const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
          const probe = /PROBE_RESULT (\{.*?\})(?:\\n|\n|"|$)/s.exec(text.replace(/\\"/g, '"'));
          console.log(`< ${block.is_error ? "ERROR " : ""}${probe ? "PROBE_RESULT " + probe[1] : text.replace(/\s+/g, " ").slice(-500)}`);
        }
      }
    } else if (m.type === "result") {
      console.log(`\nresult: ${m.subtype}, turns ${m.num_turns}, cost $${m.total_cost_usd.toFixed(4)}`);
      if (m.subtype === "success") console.log(m.result);
      if (m.permission_denials.length > 0) console.log("permission denials:", m.permission_denials.map((d) => d.tool_name).join(", "));
    }
  }
} catch (err) {
  console.log("THREW:", err instanceof Error ? err.message : String(err));
} finally {
  if (scenario === "boundaries") tearDownBoundaryFixtures();
  console.log("worktree status after run:");
  console.log(execFileSync("git", ["status", "--short"], { cwd: worktree, encoding: "utf8" }) || "  (clean)");
}
