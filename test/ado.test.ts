import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdoClient, AdoError } from "../src/ado/client.js";
import { createGate, gateEnvironment } from "../src/pipeline/gate.js";
import { testConfig } from "./helpers/fakeAgent.js";

interface Call {
  method: string;
  url: string;
  body: unknown;
  auth: string | null;
}

function fakeAdo(responses: Array<{ status?: number; json?: unknown; html?: string; throws?: string }>) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init?.headers).get("authorization") });
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    if (next.throws) throw new Error(next.throws);
    if (next.html !== undefined) return new Response(next.html, { status: next.status ?? 203, headers: { "content-type": "text/html" } });
    return new Response(JSON.stringify(next.json ?? {}), { status: next.status ?? 200, headers: { "content-type": "application/json; charset=utf-8" } });
  }) as typeof fetch;
  const client = new AdoClient({
    baseUrl: "https://ado.example.com/",
    collection: "Default Collection",
    project: "Trade Hub",
    repository: "TradeHub",
    token: "pat-secret",
    apiVersion: "7.0",
    fetch: fetchImpl,
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { client, calls, sleeps };
}

// Shapes observed against Azure DevOps Server 2022 in the walking skeleton (docs/skeleton-findings.md).
const rawPr = (id: number, status = "active") => ({ pullRequestId: id, status, sourceRefName: "refs/heads/ai/T-1", targetRefName: "refs/heads/main", isDraft: false, title: "T-1: x" });
const BASE = "https://ado.example.com/Default%20Collection/Trade%20Hub";

describe("Azure DevOps pull request client", () => {
  it("finds the active pull request for a source branch", async () => {
    const { client, calls } = fakeAdo([{ json: { count: 1, value: [rawPr(12887)] } }]);
    expect(await client.findActivePullRequest("ai/T-1")).toEqual({ id: 12887, status: "active", url: `${BASE}/_git/TradeHub/pullrequest/12887` });
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.url).toBe(`${BASE}/_apis/git/repositories/TradeHub/pullrequests?searchCriteria.sourceRefName=refs%2Fheads%2Fai%2FT-1&searchCriteria.status=active&$top=1&api-version=7.0`);
    // A personal access token is the password of basic auth with an empty user.
    expect(calls[0]?.auth).toBe("Basic " + Buffer.from(":pat-secret").toString("base64"));
  });

  it("returns null when no pull request is active (completed and abandoned ones are not returned by the query)", async () => {
    const { client } = fakeAdo([{ json: { count: 0, value: [] } }]);
    expect(await client.findActivePullRequest("ai/T-1")).toBeNull();
  });

  it("creates a non-draft pull request with title, description, source, and target, and no reviewers", async () => {
    const { client, calls } = fakeAdo([{ status: 201, json: rawPr(12888) }]);
    const pr = await client.createPullRequest({ sourceBranch: "ai/T-1", targetBranch: "main", title: "T-1: Show the fee", description: "Summary.\n\nJira ticket: https://example.atlassian.net/browse/T-1" });
    expect(pr).toMatchObject({ id: 12888, url: `${BASE}/_git/TradeHub/pullrequest/12888` });
    expect(calls[0]).toMatchObject({ method: "POST", url: `${BASE}/_apis/git/repositories/TradeHub/pullrequests?api-version=7.0` });
    expect(calls[0]?.body).toEqual({
      sourceRefName: "refs/heads/ai/T-1",
      targetRefName: "refs/heads/main",
      title: "T-1: Show the fee",
      description: "Summary.\n\nJira ticket: https://example.atlassian.net/browse/T-1",
      isDraft: false,
    });
  });

  it("truncates a description beyond the server's limit", async () => {
    const { client, calls } = fakeAdo([{ status: 201, json: rawPr(1) }]);
    await client.createPullRequest({ sourceBranch: "b", targetBranch: "main", title: "t", description: "x".repeat(5000) });
    const sent = (calls[0]?.body as { description: string }).description;
    expect(sent.length).toBeLessThanOrEqual(4000);
    expect(sent.endsWith("(truncated)")).toBe(true);
  });

  it("retries server errors and network failures, then succeeds", async () => {
    const { client, calls, sleeps } = fakeAdo([{ status: 503 }, { throws: "ECONNRESET" }, { json: { count: 0, value: [] } }]);
    expect(await client.findActivePullRequest("ai/T-1")).toBeNull();
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 2000]);
  });

  it("reports a client error with the server's message and does not retry it", async () => {
    const { client, calls } = fakeAdo([{ status: 409, json: { message: "TF401179: An active pull request for the source and target branch already exists." } }]);
    const error = await client.createPullRequest({ sourceBranch: "b", targetBranch: "main", title: "t", description: "d" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdoError);
    expect((error as AdoError).status).toBe(409);
    expect((error as AdoError).message).toContain("TF401179");
    expect((error as AdoError).message).not.toContain("pat-secret");
    expect(calls).toHaveLength(1);
  });

  it("treats a sign-in page as a failure instead of an empty result", async () => {
    const { client } = fakeAdo([{ status: 203, html: "<html>Sign in</html>" }]);
    await expect(client.findActivePullRequest("ai/T-1")).rejects.toThrow(/token may be invalid or expired/);
  });
});

describe("check gate", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gate-test-")));
  const script = (name: string, body: string): string => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
    return `./${name}`;
  };
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

  it("passes when every command succeeds", async () => {
    expect(await createGate([script("ok.sh", "exit 0"), "true"], env)(dir)).toEqual([]);
  });

  it("runs every command, passes arguments, and reports each failure with its output", async () => {
    const gate = createGate([script("bad.sh", 'echo "error - lib/a.dart:1 $1 $2"; echo "on stderr" >&2; exit 3') + " apps packages", script("ok2.sh", "exit 0"), script("silent.sh", "exit 1")], env);
    const failures = await gate(dir);
    expect(failures.map((failure) => failure.command)).toEqual(["./bad.sh apps packages", "./silent.sh"]);
    expect(failures[0]?.output).toContain("error - lib/a.dart:1 apps packages");
    expect(failures[0]?.output).toContain("on stderr");
    expect(failures[1]?.output).toBe("exited with 1");
  });

  it("runs commands with standard input closed, so a prompt cannot hang the gate", async () => {
    // Like `bloc lint`'s update prompt: waits for an answer when a terminal is attached.
    const prompt = script("prompt.sh", 'printf "Update now? [y/n] "; if read answer; then echo "got $answer"; exit 1; else echo "no input"; exit 0; fi');
    expect(await createGate([prompt], env)(dir)).toEqual([]);
  }, 5_000);

  it("reports a command that does not exist as a failure", async () => {
    const failures = await createGate(["no-such-check-command --flag"], env)(dir);
    expect(failures).toHaveLength(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives the checks an environment without the service's credentials", () => {
    const config = testConfig();
    const gateEnv = gateEnvironment(config, { PATH: "/usr/bin", HOME: "/home/agent", JIRA_API_TOKEN: "jira-secret", ADO_TOKEN: "ado-secret", ANTHROPIC_API_KEY: "sk-secret" });
    expect(Object.keys(gateEnv).sort()).toEqual(["CI", "FLUTTER_SUPPRESS_ANALYTICS", "HOME", "PATH"]);
    expect(JSON.stringify(gateEnv)).not.toMatch(/secret/);
  });
});
