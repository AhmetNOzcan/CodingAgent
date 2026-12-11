export interface JiraIssue {
  key: string;
  summary: string;
  /** Plain text; empty when the ticket has no description. */
  description: string;
  labels: string[];
  assigneeAccountId: string | null;
  assigneeName: string | null;
  status: string;
}

export interface JiraComment {
  id: string;
  authorAccountId: string | null;
  authorName: string;
  body: string;
  created: Date;
}

export class JiraError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(`Jira ${method} ${path} failed with ${status}: ${detail}`);
    this.name = "JiraError";
  }
}

export interface JiraClientOptions {
  baseUrl: string;
  email: string;
  apiToken: string;
  fetch?: typeof fetch;
  /** Waits between retries; replaceable in tests. */
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => (value !== null && typeof value === "object" ? (value as Json) : {});
const str = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);

const ISSUE_FIELDS = ["summary", "description", "labels", "assignee", "status"];

function toIssue(raw: unknown): JiraIssue {
  const issue = obj(raw);
  const fields = obj(issue.fields);
  const assignee = obj(fields.assignee);
  return {
    key: str(issue.key),
    summary: str(fields.summary),
    // Version 2 of the API returns plain text; an empty description is null.
    description: str(fields.description),
    labels: Array.isArray(fields.labels) ? fields.labels.filter((l): l is string => typeof l === "string") : [],
    assigneeAccountId: typeof assignee.accountId === "string" ? assignee.accountId : null,
    assigneeName: typeof assignee.displayName === "string" ? assignee.displayName : null,
    status: str(obj(fields.status).name),
  };
}

function toComment(raw: unknown): JiraComment {
  const comment = obj(raw);
  const author = obj(comment.author);
  return {
    id: str(comment.id),
    authorAccountId: typeof author.accountId === "string" ? author.accountId : null,
    authorName: str(author.displayName, "unknown"),
    body: str(comment.body),
    created: new Date(str(comment.created)),
  };
}

/** Jira Cloud REST client covering exactly what the service does: read tickets, comment, and edit labels. */
export class JiraClient {
  private readonly baseUrl: string;
  private readonly auth: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;

  constructor(options: JiraClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.auth = "Basic " + Buffer.from(`${options.email}:${options.apiToken}`).toString("base64");
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxAttempts = options.maxAttempts ?? 4;
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(this.baseUrl + path, {
          method,
          headers: { Authorization: this.auth, Accept: "application/json", "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (err) {
        if (attempt >= this.maxAttempts) throw new JiraError(0, method, path, err instanceof Error ? err.message : String(err));
        await this.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      // Rate limiting and server errors are retried; everything else is final.
      if ((response.status === 429 || response.status >= 500) && attempt < this.maxAttempts) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** (attempt - 1));
        continue;
      }
      const text = await response.text();
      if (!response.ok) throw new JiraError(response.status, method, path, text.slice(0, 500));
      if (text === "") return undefined;
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new JiraError(response.status, method, path, "response was not JSON");
      }
    }
  }

  /** The account the service is signed in as. */
  async currentUser(): Promise<{ accountId: string; displayName: string }> {
    const me = obj(await this.request("GET", "/rest/api/2/myself"));
    return { accountId: str(me.accountId), displayName: str(me.displayName) };
  }

  /** All issues matching the JQL, following pages until there are none left. */
  async search(jql: string, pageSize = 50): Promise<JiraIssue[]> {
    const issues: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    do {
      const page = obj(
        await this.request("POST", "/rest/api/3/search/jql", {
          jql,
          maxResults: pageSize,
          // Version 3 returns descriptions as document trees, so search results carry no description.
          fields: ISSUE_FIELDS.filter((field) => field !== "description"),
          ...(nextPageToken ? { nextPageToken } : {}),
        }),
      );
      for (const raw of Array.isArray(page.issues) ? page.issues : []) issues.push(toIssue(raw));
      nextPageToken = typeof page.nextPageToken === "string" && page.nextPageToken !== "" ? page.nextPageToken : undefined;
    } while (nextPageToken);
    return issues;
  }

  async getIssue(key: string): Promise<JiraIssue> {
    return toIssue(await this.request("GET", `/rest/api/2/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS.join(",")}`));
  }

  /** Every comment on the ticket, oldest first. */
  async listComments(key: string, pageSize = 100): Promise<JiraComment[]> {
    const comments: JiraComment[] = [];
    for (let startAt = 0; ; ) {
      const page = obj(
        await this.request("GET", `/rest/api/2/issue/${encodeURIComponent(key)}/comment?startAt=${startAt}&maxResults=${pageSize}&orderBy=created`),
      );
      const batch = Array.isArray(page.comments) ? page.comments : [];
      for (const raw of batch) comments.push(toComment(raw));
      startAt += batch.length;
      if (batch.length === 0 || startAt >= Number(page.total ?? 0)) break;
    }
    return comments.sort((a, b) => a.created.getTime() - b.created.getTime());
  }

  async addComment(key: string, body: string): Promise<JiraComment> {
    return toComment(await this.request("POST", `/rest/api/2/issue/${encodeURIComponent(key)}/comment`, { body }));
  }

  /** Adds and removes labels in one request, leaving every other label as it is. */
  async updateLabels(key: string, change: { add?: string[]; remove?: string[] }): Promise<void> {
    const operations = [...(change.remove ?? []).map((label) => ({ remove: label })), ...(change.add ?? []).map((label) => ({ add: label }))];
    if (operations.length === 0) return;
    await this.request("PUT", `/rest/api/2/issue/${encodeURIComponent(key)}`, { update: { labels: operations } });
  }
}
