// Walking skeleton, task 2.5: commit with hooks disabled, push with a
// per-invocation token, open a pull request, and see build validation start.
//
//   node --env-file=.env scripts/skeleton/ado-push-pr.ts open
//   node --env-file=.env scripts/skeleton/ado-push-pr.ts cleanup <pullRequestId>
//
// `open` commits one comment line in a Dart file on the skeleton branch,
// pushes it, and creates a pull request to main. `cleanup` abandons the pull
// request and deletes the remote branch.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

const required = ["ADO_BASE_URL", "ADO_COLLECTION", "ADO_PROJECT", "ADO_REPOSITORY", "ADO_TOKEN"] as const;
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing in environment: ${missing.join(", ")}`);
  process.exit(2);
}
const serviceDir = resolve(import.meta.dirname, "../..");
const clone = realpathSync(resolve(serviceDir, process.env.SKELETON_CLONE ?? "data/tradehub-clone"));
const worktree = realpathSync(resolve(serviceDir, process.env.SKELETON_WORKTREE ?? "data/worktrees/SKELETON-1"));
const BRANCH = "ai/SKELETON-1";
const TOUCHED = "packages/core/formatting/lib/core_formatting.dart";
const enc = (name: string): string => encodeURIComponent(process.env[name] as string);
const host = (process.env.ADO_BASE_URL as string).replace(/\/+$/, "");
const apiVersion = process.env.ADO_API_VERSION ?? "7.0";
const projectUrl = `${host}/${enc("ADO_COLLECTION")}/${enc("ADO_PROJECT")}`;
const remoteUrl = `${projectUrl}/_git/${enc("ADO_REPOSITORY")}`;
const repoApi = `${projectUrl}/_apis/git/repositories/${enc("ADO_REPOSITORY")}`;
const basic = "Basic " + Buffer.from(`:${process.env.ADO_TOKEN}`).toString("base64");

/**
 * Orchestrator-side git: hooks disabled and a scrubbed environment. For
 * network commands the token travels in GIT_CONFIG_* environment variables,
 * so it is neither written to git configuration nor visible in the process
 * argument list (which `git -c http.extraheader=...` would be).
 */
function git(args: string[], opts: { cwd: string; withToken?: boolean }): string {
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
    HOME: "/var/empty", // no user-level git configuration or credential helper
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...(process.env.NODE_EXTRA_CA_CERTS ? { GIT_SSL_CAINFO: process.env.NODE_EXTRA_CA_CERTS } : {}),
  };
  if (opts.withToken) {
    env.GIT_CONFIG_COUNT = "2";
    env.GIT_CONFIG_KEY_0 = "http.extraheader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: ${basic}`;
    env.GIT_CONFIG_KEY_1 = "credential.helper";
    env.GIT_CONFIG_VALUE_1 = "";
  }
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: opts.cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function api(method: string, url: string, body?: unknown, version = apiVersion): Promise<{ status: number; json: Record<string, unknown> }> {
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}api-version=${version}`, {
    method,
    headers: { Authorization: basic, Accept: "application/json", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, json };
}

function credentialLeftovers(): string[] {
  const hits: string[] = [];
  for (const file of [join(clone, ".git/config"), join(clone, ".git/worktrees/SKELETON-1/config.worktree")]) {
    try {
      const text = readFileSync(file, "utf8");
      if (/extraheader|authorization|credential|:[^/@\s]+@/i.test(text)) hits.push(file);
    } catch {
      /* file does not exist */
    }
  }
  return hits;
}

const mode = process.argv[2];
if (mode === "open") {
  // A hook that would prove hooks ran, if they did.
  const marker = join(clone, ".git/hooks-ran-marker");
  execFileSync("sh", ["-c", `mkdir -p "${clone}/.git/hooks" && printf '#!/bin/sh\\ntouch "${marker}"\\n' > "${clone}/.git/hooks/pre-commit" && cp "${clone}/.git/hooks/pre-commit" "${clone}/.git/hooks/pre-push" && chmod +x "${clone}/.git/hooks/pre-commit" "${clone}/.git/hooks/pre-push"`]);

  appendFileSync(join(worktree, TOUCHED), "\n// Walking skeleton connectivity check; this pull request will be abandoned.\n");
  // Stage only the agent's file: pubspec.lock and the xcconfig files were changed by preparation.
  git(["add", "--", TOUCHED], { cwd: worktree });
  git(["-c", "user.name=AI Coding Agent", "-c", "user.email=ai-coding-agent@noreply.invalid", "commit", "-m", "SKELETON-1: connectivity check (will be abandoned)"], { cwd: worktree });
  console.log("committed:", git(["log", "-1", "--format=%h %an <%ae> %s"], { cwd: worktree }).trim());
  console.log("files in commit:", git(["show", "--stat", "--format=", "HEAD"], { cwd: worktree }).trim().split("\n").slice(0, -1).join("; "));

  try {
    git(["push", remoteUrl, `${BRANCH}:refs/heads/${BRANCH}`], { cwd: worktree, withToken: true });
    console.log("ok   push");
  } catch (err) {
    const e = err as { stderr?: string };
    console.log("FAIL push:", (e.stderr ?? String(err)).replaceAll(basic, "<redacted>").slice(0, 500));
    process.exit(1);
  }
  console.log(`${readFileSyncSafe(marker) ? "FAIL" : "ok  "} hooks did not run`);
  const leftovers = credentialLeftovers();
  console.log(`${leftovers.length ? "FAIL" : "ok  "} no credential in git configuration${leftovers.length ? ": " + leftovers.join(", ") : ""}`);

  const pr = await api("POST", `${repoApi}/pullrequests`, {
    sourceRefName: `refs/heads/${BRANCH}`,
    targetRefName: "refs/heads/main",
    title: "[TEST - do not review] SKELETON-1: connectivity check",
    description: "Opened by the coding agent service's walking skeleton to prove push and pull request creation. It will be abandoned and its branch deleted.",
    isDraft: false,
  });
  const prId = pr.json.pullRequestId;
  console.log(`${pr.status === 201 ? "ok  " : "FAIL"} create pull request: status ${pr.status}, id ${String(prId)}`);
  if (pr.status !== 201) {
    console.log("     response:", JSON.stringify(pr.json).slice(0, 400));
    process.exit(1);
  }
  console.log(`     ${projectUrl}/_git/${enc("ADO_REPOSITORY")}/pullrequest/${String(prId)}`);

  // Build validation is queued by branch policy shortly after creation.
  let builds = 0;
  for (let attempt = 0; attempt < 8 && builds === 0; attempt++) {
    await new Promise((res) => setTimeout(res, 8000));
    const b = await api("GET", `${projectUrl}/_apis/build/builds?branchName=refs/pull/${String(prId)}/merge&$top=10`);
    const list = Array.isArray(b.json.value) ? (b.json.value as Record<string, unknown>[]) : [];
    builds = list.length;
    if (builds > 0) console.log("ok   build validation started:", list.map((x) => `${String((x.definition as Record<string, unknown>)?.name)} [${String(x.status)}]`).join(", "));
  }
  if (builds === 0) console.log("FAIL no build found for the pull request within about a minute");
  console.log(`\nNext: node --env-file=.env scripts/skeleton/ado-push-pr.ts cleanup ${String(prId)}`);
} else if (mode === "cleanup" && process.argv[3]) {
  const prId = process.argv[3];
  const abandoned = await api("PATCH", `${repoApi}/pullrequests/${prId}`, { status: "abandoned" });
  console.log(`${abandoned.status === 200 ? "ok  " : "FAIL"} abandon pull request ${prId}: status ${abandoned.status}, now "${String(abandoned.json.status)}"`);
  try {
    git(["push", remoteUrl, "--delete", BRANCH], { cwd: worktree, withToken: true });
    console.log("ok   remote branch deleted");
  } catch (err) {
    const e = err as { stderr?: string };
    console.log("FAIL delete branch:", (e.stderr ?? String(err)).replaceAll(basic, "<redacted>").slice(0, 300));
  }
  const refs = await api("GET", `${repoApi}/refs?filter=heads/${BRANCH}`);
  console.log(`${Number(refs.json.count) === 0 ? "ok  " : "FAIL"} branch gone on the server: ${String(refs.json.count)} ref(s)`);
  execFileSync("rm", ["-f", join(clone, ".git/hooks/pre-commit"), join(clone, ".git/hooks/pre-push"), join(clone, ".git/hooks-ran-marker")]);
} else {
  console.error("usage: ado-push-pr.ts open | cleanup <pullRequestId>");
  process.exit(2);
}

function readFileSyncSafe(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}
