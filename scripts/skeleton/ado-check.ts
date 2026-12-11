// Walking skeleton, read-only part of task 2.5: prove the Azure DevOps Server
// token can see the repository and its pull requests. It changes nothing.
//
//   node --env-file=.env scripts/skeleton/ado-check.ts
//
// Needs ADO_BASE_URL (https://host), ADO_COLLECTION, ADO_PROJECT,
// ADO_REPOSITORY, ADO_TOKEN. Optional: ADO_API_VERSION (default 7.0).
// If the server uses an internal certificate authority, also set
// NODE_EXTRA_CA_CERTS=/path/to/ca.pem in the shell (not in .env).

const required = ["ADO_BASE_URL", "ADO_COLLECTION", "ADO_PROJECT", "ADO_REPOSITORY", "ADO_TOKEN"] as const;
const missing = required.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing in environment: ${missing.join(", ")}`);
  process.exit(2);
}
const env = (name: string): string => encodeURIComponent(process.env[name] as string);
const host = (process.env.ADO_BASE_URL as string).replace(/\/+$/, "");
const apiVersion = process.env.ADO_API_VERSION ?? "7.0";
const collection = `${host}/${env("ADO_COLLECTION")}`;
const repo = `${collection}/${env("ADO_PROJECT")}/_apis/git/repositories/${env("ADO_REPOSITORY")}`;
// A personal access token is sent as the password of basic auth with an empty user.
const auth = "Basic " + Buffer.from(`:${process.env.ADO_TOKEN}`).toString("base64");

let failures = 0;

async function get(url: string, version: string = apiVersion): Promise<{ status: number; json: Record<string, unknown> }> {
  const sep = url.includes("?") ? "&" : "?";
  try {
    const res = await fetch(`${url}${sep}api-version=${version}`, {
      headers: { Authorization: auth, Accept: "application/json" },
      redirect: "manual", // an expired token redirects to a sign-in page
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text.slice(0, 200) };
    }
    return { status: res.status, json };
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : "";
    return { status: 0, json: { raw: `${err instanceof Error ? err.message : String(err)}${cause}` } };
  }
}

function report(step: string, ok: boolean, detail: string): void {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${step}: ${detail}`);
}

// connectionData only exists as a preview resource.
const connection = await get(`${collection}/_apis/connectionData`, `${apiVersion}-preview`);
const user = (connection.json.authenticatedUser ?? {}) as Record<string, unknown>;
report("authenticate", connection.status === 200, `status ${connection.status}, signed in as "${String(user.providerDisplayName ?? user.customDisplayName ?? "?")}"`);
if (connection.status !== 200) console.log("     response:", JSON.stringify(connection.json).slice(0, 300));

const repository = await get(repo);
report("read repository", repository.status === 200, `status ${repository.status}, default branch ${String(repository.json.defaultBranch)}`);

const refs = await get(`${repo}/refs?filter=heads/main`);
report("read branch main", refs.status === 200 && Number(refs.json.count) > 0, `status ${refs.status}, ${String(refs.json.count)} ref(s)`);

const prs = await get(`${repo}/pullrequests?searchCriteria.status=active&$top=1`);
report("list pull requests", prs.status === 200, `status ${prs.status}, ${String(prs.json.count)} returned`);

console.log(
  failures === 0
    ? "\nRead access works. Push and pull request creation are proven in task 2.5 with a real branch."
    : `\n${failures} check(s) failed.`,
);
process.exit(failures === 0 ? 0 : 1);
