export interface PullRequest {
  id: number;
  /** Address of the pull request in the browser. */
  url: string;
  status: string;
}

export class AdoError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(`Azure DevOps ${method} ${path} failed with ${status}: ${detail}`);
    this.name = "AdoError";
  }
}

export interface AdoClientOptions {
  baseUrl: string;
  collection: string;
  project: string;
  repository: string;
  token: string;
  apiVersion: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json => (value !== null && typeof value === "object" ? (value as Json) : {});

/** Azure DevOps limits a pull request description to 4000 characters. */
const MAX_DESCRIPTION = 4000;

/** Pull request calls on Azure DevOps Server: find the active one for a branch, or create one. */
export class AdoClient {
  private readonly projectUrl: string;
  private readonly repositoryPath: string;
  private readonly auth: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;

  constructor(private readonly options: AdoClientOptions) {
    const host = options.baseUrl.replace(/\/+$/, "");
    this.projectUrl = `${host}/${encodeURIComponent(options.collection)}/${encodeURIComponent(options.project)}`;
    this.repositoryPath = `/_apis/git/repositories/${encodeURIComponent(options.repository)}`;
    // A personal access token is sent as the password of basic auth with an empty user name.
    this.auth = "Basic " + Buffer.from(`:${options.token}`).toString("base64");
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.maxAttempts = options.maxAttempts ?? 4;
  }

  private webUrl(id: number): string {
    return `${this.projectUrl}/_git/${encodeURIComponent(this.options.repository)}/pullrequest/${id}`;
  }

  private toPullRequest(raw: unknown): PullRequest {
    const pr = obj(raw);
    const id = Number(pr.pullRequestId);
    return { id, url: this.webUrl(id), status: typeof pr.status === "string" ? pr.status : "" };
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const separator = path.includes("?") ? "&" : "?";
    const url = `${this.projectUrl}${path}${separator}api-version=${this.options.apiVersion}`;
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: { Authorization: this.auth, Accept: "application/json", "Content-Type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (err) {
        if (attempt >= this.maxAttempts) throw new AdoError(0, method, path, err instanceof Error ? err.message : String(err));
        await this.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < this.maxAttempts) {
        await this.sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      const text = await response.text();
      // An expired token is answered with a sign-in page (203 or a redirect), not a 401.
      const isJson = (response.headers.get("content-type") ?? "").includes("json");
      if (!response.ok || response.status === 203 || !isJson) {
        const detail = isJson ? String(obj(safeParse(text)).message ?? text.slice(0, 300)) : "the response was not JSON; the token may be invalid or expired";
        throw new AdoError(response.status, method, path, detail);
      }
      return safeParse(text);
    }
  }

  /** The active pull request whose source is `branch`, or null. Completed and abandoned ones do not count. */
  async findActivePullRequest(branch: string): Promise<PullRequest | null> {
    const source = encodeURIComponent(`refs/heads/${branch}`);
    const list = obj(await this.request("GET", `${this.repositoryPath}/pullrequests?searchCriteria.sourceRefName=${source}&searchCriteria.status=active&$top=1`));
    const first = Array.isArray(list.value) ? list.value[0] : undefined;
    return first === undefined ? null : this.toPullRequest(first);
  }

  /** Creates a pull request that is not a draft, so branch policies start build validation. No reviewers are added. */
  async createPullRequest(input: { sourceBranch: string; targetBranch: string; title: string; description: string }): Promise<PullRequest> {
    const description = input.description.length > MAX_DESCRIPTION ? `${input.description.slice(0, MAX_DESCRIPTION - 20)}\n\n(truncated)` : input.description;
    return this.toPullRequest(
      await this.request("POST", `${this.repositoryPath}/pullrequests`, {
        sourceRefName: `refs/heads/${input.sourceBranch}`,
        targetRefName: `refs/heads/${input.targetBranch}`,
        title: input.title.slice(0, 400),
        description,
        isDraft: false,
      }),
    );
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}
