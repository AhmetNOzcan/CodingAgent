// Walking skeleton, task 2.1: prove the Jira Cloud calls the service needs.
//
//   node --env-file=.env scripts/skeleton/jira-check.ts            # read-only
//   node --env-file=.env scripts/skeleton/jira-check.ts --write    # also comments and toggles a label
//
// Needs JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_TEST_ISSUE.
// Optional: JIRA_JQL (defaults to the trigger-label query).

const required = ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN", "JIRA_TEST_ISSUE"] as const;
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing in environment: ${missing.join(", ")}`);
  process.exit(2);
}
const base = (process.env.JIRA_BASE_URL as string).replace(/\/+$/, "");
const issueKey = process.env.JIRA_TEST_ISSUE as string;
const jql = process.env.JIRA_JQL ?? 'labels = "aiagent" ORDER BY created ASC';
const write = process.argv.includes("--write");
const auth = "Basic " + Buffer.from(`${process.env.JIRA_EMAIL}:${process.env.JIRA_API_TOKEN}`).toString("base64");
const PROBE_LABEL = "ai-skeleton-probe";

let failures = 0;

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: auth, Accept: "application/json", "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text.slice(0, 300);
  }
  return { status: res.status, json };
}

function report(step: string, ok: boolean, detail: string): void {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${step}: ${detail}`);
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});

// 1. Who am I (the bot's account id is what authors are compared against).
const me = await call("GET", "/rest/api/2/myself");
const myAccountId = obj(me.json).accountId;
report("current user", me.status === 200 && typeof myAccountId === "string", `status ${me.status}, accountId ${String(myAccountId)}`);

// 2. JQL search with token paging.
const search = await call("POST", "/rest/api/3/search/jql", { jql, maxResults: 2, fields: ["summary", "labels", "assignee"] });
const s = obj(search.json);
if (typeof s.nextPageToken === "string") {
  const page2 = await call("POST", "/rest/api/3/search/jql", { jql, maxResults: 2, fields: ["summary"], nextPageToken: s.nextPageToken });
  const n = Array.isArray(obj(page2.json).issues) ? (obj(page2.json).issues as unknown[]).length : -1;
  report("search page 2", page2.status === 200 && n >= 0, `status ${page2.status}, ${n} issue(s)`);
}
const found = Array.isArray(s.issues) ? s.issues.length : -1;
report("search", search.status === 200 && found >= 0, `status ${search.status}, ${found} issue(s) in first page, nextPageToken ${s.nextPageToken ? "present" : "absent"}`);
if (search.status !== 200) console.log("     response:", JSON.stringify(search.json).slice(0, 300));

// 3. Read the test issue.
const fields = "summary,description,labels,assignee,status";
const before = await call("GET", `/rest/api/2/issue/${issueKey}?fields=${fields}`);
const f = obj(obj(before.json).fields);
const assigneeId = obj(f.assignee).accountId;
const statusName = obj(f.status).name;
report(
  "read issue",
  before.status === 200,
  `status ${before.status}, description is ${f.description === null ? "empty (null)" : typeof f.description}, labels ${JSON.stringify(f.labels)}, assignee accountId ${String(assigneeId)}, status "${String(statusName)}"`,
);

// 4. Read comments.
const comments = await call("GET", `/rest/api/2/issue/${issueKey}/comment`);
const list = Array.isArray(obj(comments.json).comments) ? (obj(comments.json).comments as unknown[]) : [];
const first = obj(list[0]);
report(
  "read comments",
  comments.status === 200,
  `status ${comments.status}, ${list.length} comment(s)` +
    (list.length > 0 ? `, first body is ${typeof first.body}, author accountId ${String(obj(first.author).accountId)}, created ${String(first.created)}` : ""),
);

if (!write) {
  console.log("\nRead-only checks done. Re-run with --write to post a comment and toggle a label on " + issueKey + ".");
} else {
  // 5. Add a comment.
  const added = await call("POST", `/rest/api/2/issue/${issueKey}/comment`, {
    body: "Connectivity check from the coding agent service (walking skeleton). Safe to delete.",
  });
  report("add comment", added.status === 201, `status ${added.status}, author is bot: ${obj(obj(added.json).author).accountId === myAccountId}`);

  // 6. Add, then remove, a label; other labels must be untouched.
  const add = await call("PUT", `/rest/api/2/issue/${issueKey}`, { update: { labels: [{ add: PROBE_LABEL }] } });
  report("add label", add.status === 204, `status ${add.status}`);
  const remove = await call("PUT", `/rest/api/2/issue/${issueKey}`, { update: { labels: [{ remove: PROBE_LABEL }] } });
  report("remove label", remove.status === 204, `status ${remove.status}`);

  // 7. Status, assignee, and the original labels are unchanged.
  const after = await call("GET", `/rest/api/2/issue/${issueKey}?fields=${fields}`);
  const g = obj(obj(after.json).fields);
  const same =
    obj(g.status).name === statusName &&
    obj(g.assignee).accountId === assigneeId &&
    JSON.stringify([...((g.labels as string[]) ?? [])].sort()) === JSON.stringify([...((f.labels as string[]) ?? [])].sort());
  report("status, assignee, labels unchanged", same, `status "${String(obj(g.status).name)}", labels ${JSON.stringify(g.labels)}`);
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
