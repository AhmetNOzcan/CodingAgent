/* global process, console, fetch, Buffer */
// Usage: node --env-file=.env scripts/debug/ticket.mjs <KEY> [+label|-label ...]
// Shows a ticket's labels and comments; +label / -label change labels the way a person would.
const { JIRA_BASE_URL: base, JIRA_EMAIL: email, JIRA_API_TOKEN: token } = process.env;
const headers = { authorization: "Basic " + Buffer.from(`${email}:${token}`).toString("base64"), "content-type": "application/json" };
const [key, ...changes] = process.argv.slice(2);
if (changes.length > 0) {
  const labels = changes.map((c) => (c.startsWith("+") ? { add: c.slice(1) } : { remove: c.slice(1) }));
  const r = await fetch(`${base}/rest/api/2/issue/${key}`, { method: "PUT", headers, body: JSON.stringify({ update: { labels } }) });
  console.log("label update:", r.status);
}
const issue = await (await fetch(`${base}/rest/api/2/issue/${key}?fields=labels,comment`, { headers })).json();
console.log(key, "labels:", JSON.stringify(issue.fields.labels));
for (const c of issue.fields.comment.comments) console.log(`--- comment ${c.id} ${c.created}\n${c.body}`);
