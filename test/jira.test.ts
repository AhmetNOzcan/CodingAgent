import { describe, expect, it } from "vitest";
import { JiraClient, JiraError, type JiraComment, type JiraIssue } from "../src/jira/client.js";
import { AUTOMATED_PREFIX, automatedBody, checkReplies, ineligibleReason, isEligible, postServiceComment, setStateLabel } from "../src/jira/tickets.js";

interface Call {
  method: string;
  path: string;
  body: unknown;
  auth: string | null;
}

/** A fetch stand-in that replays queued responses and records what was asked. */
function fakeJira(responses: Array<{ status?: number; json?: unknown; headers?: Record<string, string>; throws?: string }>) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({
      method: init?.method ?? "GET",
      path: url.pathname + url.search,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: new Headers(init?.headers).get("authorization"),
    });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request ${init?.method} ${url.pathname}`);
    if (next.throws) throw new Error(next.throws);
    // A 204 response must not carry a body.
    return new Response(next.json === undefined ? null : JSON.stringify(next.json), { status: next.status ?? 200, headers: next.headers ?? {} });
  }) as typeof fetch;
  const client = new JiraClient({
    baseUrl: "https://example.atlassian.net/",
    email: "bot@example.com",
    apiToken: "secret",
    fetch: fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { client, calls, sleeps };
}

// Shapes observed against Jira Cloud in the walking skeleton (docs/skeleton-findings.md).
const rawIssue = (key: string, over: Record<string, unknown> = {}) => ({
  id: "10001",
  key,
  fields: { summary: `Summary of ${key}`, description: null, labels: ["aiagent"], assignee: { accountId: "acc-dev", displayName: "Dev" }, status: { name: "To Do" }, ...over },
});
const rawComment = (id: string, accountId: string, created: string, body = `comment ${id}`) => ({
  id,
  author: { accountId, displayName: `User ${accountId}` },
  body,
  created,
});

describe("JiraClient", () => {
  it("sends basic auth built from the email and token", async () => {
    const { client, calls } = fakeJira([{ json: { accountId: "acc-bot", displayName: "Bot" } }]);
    expect(await client.currentUser()).toEqual({ accountId: "acc-bot", displayName: "Bot" });
    expect(calls[0]).toMatchObject({ method: "GET", path: "/rest/api/2/myself" });
    expect(calls[0]?.auth).toBe("Basic " + Buffer.from("bot@example.com:secret").toString("base64"));
  });

  it("follows search pages by token", async () => {
    const { client, calls } = fakeJira([
      { json: { issues: [rawIssue("T-1"), rawIssue("T-2")], nextPageToken: "page2" } },
      { json: { issues: [rawIssue("T-3", { assignee: null })] } },
    ]);
    const issues = await client.search('labels = "aiagent"', 2);
    expect(issues.map((i) => i.key)).toEqual(["T-1", "T-2", "T-3"]);
    expect(issues[2]?.assigneeAccountId).toBeNull();
    expect(calls[0]).toMatchObject({ method: "POST", path: "/rest/api/3/search/jql", body: { jql: 'labels = "aiagent"', maxResults: 2 } });
    expect(calls[1]?.body).toMatchObject({ nextPageToken: "page2" });
  });

  it("reads an issue, treating a null description as empty", async () => {
    const { client, calls } = fakeJira([{ json: rawIssue("T-1", { labels: ["aiagent", "ai-working", "backend"] }) }]);
    const issue = await client.getIssue("T-1");
    expect(issue).toEqual<JiraIssue>({
      key: "T-1",
      summary: "Summary of T-1",
      description: "",
      labels: ["aiagent", "ai-working", "backend"],
      assigneeAccountId: "acc-dev",
      assigneeName: "Dev",
      status: "To Do",
    });
    expect(calls[0]?.path).toBe("/rest/api/2/issue/T-1?fields=summary,description,labels,assignee,status");
  });

  it("lists all comments across pages, oldest first", async () => {
    const { client, calls } = fakeJira([
      { json: { total: 3, comments: [rawComment("2", "a", "2026-12-02T10:00:00.000+0000"), rawComment("1", "b", "2026-12-01T10:00:00.000+0000")] } },
      { json: { total: 3, comments: [rawComment("3", "a", "2026-12-03T10:00:00.000+0000")] } },
    ]);
    const comments = await client.listComments("T-1", 2);
    expect(comments.map((c) => c.id)).toEqual(["1", "2", "3"]);
    expect(comments[0]).toMatchObject({ authorAccountId: "b", authorName: "User b", body: "comment 1" });
    expect(comments[0]?.created.toISOString()).toBe("2026-12-01T10:00:00.000Z");
    expect(calls[1]?.path).toContain("startAt=2");
  });

  it("adds a comment with a plain-text body and returns its id", async () => {
    const { client, calls } = fakeJira([{ status: 201, json: rawComment("555", "acc-bot", "2026-12-10T10:00:00.000+0000", "hello") }]);
    expect((await client.addComment("T-1", "hello")).id).toBe("555");
    expect(calls[0]).toMatchObject({ method: "POST", path: "/rest/api/2/issue/T-1/comment", body: { body: "hello" } });
  });

  it("updates labels with add and remove operations only", async () => {
    const { client, calls } = fakeJira([{ status: 204 }]);
    await client.updateLabels("T-1", { add: ["ai-waiting"], remove: ["ai-working"] });
    expect(calls[0]).toMatchObject({ method: "PUT", path: "/rest/api/2/issue/T-1", body: { update: { labels: [{ remove: "ai-working" }, { add: "ai-waiting" }] } } });
  });

  it("sends nothing when there is no label change", async () => {
    const { client, calls } = fakeJira([]);
    await client.updateLabels("T-1", {});
    expect(calls).toHaveLength(0);
  });

  it("backs off on rate limiting using Retry-After, then succeeds", async () => {
    const { client, calls, sleeps } = fakeJira([{ status: 429, headers: { "retry-after": "7" } }, { status: 503 }, { json: { accountId: "x", displayName: "X" } }]);
    await client.currentUser();
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([7000, 2000]);
  });

  it("retries a network failure and gives up after the attempt limit", async () => {
    const { client, calls } = fakeJira([{ throws: "ECONNRESET" }, { throws: "ECONNRESET" }, { throws: "ECONNRESET" }, { throws: "ECONNRESET" }]);
    await expect(client.currentUser()).rejects.toThrow(/ECONNRESET/);
    expect(calls).toHaveLength(4);
  });

  it("does not retry a client error and reports the status", async () => {
    const { client, calls } = fakeJira([{ status: 403, json: { errorMessages: ["no permission"] } }]);
    const error = await client.addComment("T-1", "x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JiraError);
    expect((error as JiraError).status).toBe(403);
    expect((error as JiraError).message).toContain("no permission");
    expect(calls).toHaveLength(1);
  });
});

const issue = (over: Partial<JiraIssue> = {}): JiraIssue => ({
  key: "T-1",
  summary: "s",
  description: "",
  labels: ["aiagent"],
  assigneeAccountId: "acc-dev",
  assigneeName: "Dev",
  status: "To Do",
  ...over,
});

describe("eligibility", () => {
  it("accepts a labelled, assigned ticket with no service label", () => {
    expect(isEligible(issue(), "aiagent")).toBe(true);
    expect(isEligible(issue({ labels: ["aiagent", "backend", "urgent"] }), "aiagent")).toBe(true);
  });

  it("skips an unassigned ticket", () => {
    expect(ineligibleReason(issue({ assigneeAccountId: null }), "aiagent")).toBe("unassigned");
  });

  it.each(["ai-working", "ai-waiting", "ai-pr-open", "ai-failed"])("skips a ticket already carrying %s", (label) => {
    expect(ineligibleReason(issue({ labels: ["aiagent", label] }), "aiagent")).toBe("has_state_label");
  });

  it("skips a ticket without the trigger label", () => {
    expect(ineligibleReason(issue({ labels: ["backend"] }), "aiagent")).toBe("no_trigger");
    expect(isEligible(issue({ labels: ["robot"] }), "robot")).toBe(true);
  });
});

describe("state label writer", () => {
  /** Applies the recorded operations to a label set, the way Jira would. */
  async function apply(labels: string[], label: Parameters<typeof setStateLabel>[2]): Promise<string[]> {
    let result = [...labels];
    const client = {
      updateLabels: async (_key: string, change: { add?: string[]; remove?: string[] }) => {
        result = result.filter((l) => !(change.remove ?? []).includes(l));
        result.push(...(change.add ?? []));
      },
    };
    await setStateLabel(client, { key: "T-1", labels }, label);
    return result.sort();
  }

  it("swaps exactly one service label on every transition and keeps all others", async () => {
    const others = ["aiagent", "backend", "ai-related-but-not-ours"];
    let labels = [...others];
    for (const next of ["ai-working", "ai-waiting", "ai-working", "ai-pr-open", "ai-working", "ai-failed"] as const) {
      labels = await apply(labels, next);
      expect(labels).toEqual([...others, next].sort());
    }
    expect(await apply(labels, null)).toEqual([...others].sort());
  });

  it("repairs a ticket that somehow carries two service labels", async () => {
    expect(await apply(["aiagent", "ai-working", "ai-failed"], "ai-waiting")).toEqual(["ai-waiting", "aiagent"]);
  });

  it("makes no request when the label is already right", async () => {
    let calls = 0;
    const client = {
      updateLabels: async (_key: string, change: { add?: string[]; remove?: string[] }) => {
        if ((change.add ?? []).length + (change.remove ?? []).length > 0) calls++;
      },
    };
    await setStateLabel(client, { key: "T-1", labels: ["aiagent", "ai-working"] }, "ai-working");
    expect(calls).toBe(0);
  });
});

describe("reply detection", () => {
  const at = (iso: string) => new Date(iso);
  const comment = (id: string, authorAccountId: string, created: string): JiraComment => ({ id, authorAccountId, authorName: authorAccountId, body: `body ${id}`, created: at(created) });
  const question = at("2026-12-05T10:00:00Z");
  const none = new Set<string>();

  it("sees the assignee's reply after the question", () => {
    const result = checkReplies([comment("1", "acc-dev", "2026-12-04T10:00:00Z"), comment("2", "acc-dev", "2026-12-05T11:00:00Z")], question, "acc-dev", none);
    expect(result.assigneeReplied).toBe(true);
    expect(result.newComments.map((c) => c.id)).toEqual(["2"]);
  });

  it("ignores a comment from someone who is not the assignee, but still reports it", () => {
    const result = checkReplies([comment("2", "acc-other", "2026-12-05T11:00:00Z")], question, "acc-dev", none);
    expect(result.assigneeReplied).toBe(false);
    expect(result.newComments).toHaveLength(1);
  });

  it("ignores the service's own comments", () => {
    const result = checkReplies([comment("7", "acc-bot", "2026-12-05T11:00:00Z")], question, "acc-dev", new Set(["7"]));
    expect(result).toEqual({ newComments: [], assigneeReplied: false });
  });

  it("tells the assignee's reply from the service's comment when both use one account", () => {
    const comments = [comment("7", "acc-dev", "2026-12-05T10:00:01Z"), comment("8", "acc-dev", "2026-12-05T12:00:00Z")];
    expect(checkReplies([comments[0] as JiraComment], question, "acc-dev", new Set(["7"])).assigneeReplied).toBe(false);
    const result = checkReplies(comments, question, "acc-dev", new Set(["7"]));
    expect(result.assigneeReplied).toBe(true);
    expect(result.newComments.map((c) => c.id)).toEqual(["8"]);
  });

  it("follows a reassignment: the new assignee's comment counts, the old one's does not", () => {
    const comments = [comment("2", "acc-old", "2026-12-05T11:00:00Z")];
    expect(checkReplies(comments, question, "acc-new", none).assigneeReplied).toBe(false);
    expect(checkReplies([...comments, comment("3", "acc-new", "2026-12-06T09:00:00Z")], question, "acc-new", none).assigneeReplied).toBe(true);
  });

  it("returns every new comment oldest first, and nothing for an unassigned ticket", () => {
    const result = checkReplies([comment("3", "b", "2026-12-07T10:00:00Z"), comment("2", "a", "2026-12-06T10:00:00Z")], question, null, none);
    expect(result.newComments.map((c) => c.id)).toEqual(["2", "3"]);
    expect(result.assigneeReplied).toBe(false);
  });

  it("marks posted comments as automated", () => {
    expect(automatedBody("What should the limit be?")).toBe(`${AUTOMATED_PREFIX}\n\nWhat should the limit be?`);
  });

  it("posts as automated and records the comment id, so the post is not read back as a reply", async () => {
    const recorded = new Set<string>();
    const posted: JiraComment[] = [];
    const client = {
      addComment: async (_key: string, body: string) => {
        const c: JiraComment = { id: "900", authorAccountId: "acc-dev", authorName: "Dev", body, created: at("2026-12-05T10:00:00.500Z") };
        posted.push(c);
        return c;
      },
    };
    const store = {
      recordServiceComment: async (_key: string, id: string) => {
        recorded.add(id);
      },
    };
    const result = await postServiceComment(client, store, "T-1", "Which currency?");
    expect(result.body.startsWith(AUTOMATED_PREFIX)).toBe(true);
    expect(recorded).toEqual(new Set(["900"]));
    expect(checkReplies(posted, question, "acc-dev", recorded).assigneeReplied).toBe(false);
  });
});
