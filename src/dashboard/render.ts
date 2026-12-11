import type { TicketState } from "../db/ticketStore.js";
import { TICKET_STATES, type DashboardTicket, type Snapshot } from "./queries.js";
import type { DashboardSettings } from "./settings.js";

/** Seconds between the page's own reloads. */
export const REFRESH_SECONDS = 30;
/** Longest failure reason shown. */
export const REASON_LIMIT = 200;

export type PageSettings = Pick<DashboardSettings, "jiraBaseUrl" | "monthlyCostCapUsd" | "ticketCostCapUsd" | "budgetTimeZone">;

const STATE_NAMES: Record<TicketState, string> = {
  WORKING: "Working",
  WAITING: "Waiting for an answer",
  PR_OPEN: "Pull request open",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};

/** The value of `?state=` for a state. */
export const stateParam = (state: TicketState): string => state.toLowerCase();

/** The state a `?state=` value names, or null for none or an unknown one. */
export function parseStateParam(value: string | null): TicketState | null {
  const wanted = value?.trim().toUpperCase();
  return TICKET_STATES.find((state) => state === wanted) ?? null;
}

/** Every stored value passes through here before it reaches the page. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);
}

/** The address itself when it is a web address, otherwise null. */
export function webLink(value: string | null): string | null {
  if (value === null || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The first line of a failure reason, cut to a fixed length. The rest of a
 * reason can hold the output of the repository's checks, which stays on the
 * Jira ticket.
 */
export function shortReason(reason: string | null): string {
  const first = (reason ?? "").split("\n").find((line) => line.trim() !== "")?.trim() ?? "";
  return first.length > REASON_LIMIT ? `${first.slice(0, REASON_LIMIT - 1).trimEnd()}…` : first;
}

const usd = (amount: number): string => `$${amount.toFixed(2)}`;

function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 === 0 || hours >= 10 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} days`;
}

const ago = (from: Date, now: Date): string => (now.getTime() - from.getTime() < 60_000 ? "just now" : `${duration(now.getTime() - from.getTime())} ago`);

function clock(timeZone: string): (date: Date) => string {
  const format = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
  return (date) => format.format(date);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--text:#1c2330;--muted:#5d6878;--line:#e1e5eb;--accent:#2f6fed;--track:#e6e9ef;
--working:#1d63d8;--working-bg:#e4edfd;--waiting:#8a5a00;--waiting-bg:#fdf1d3;--pr:#1a7a45;--pr-bg:#dff5e7;--failed:#b3261e;--failed-bg:#fde5e3;--cancelled:#5d6878;--cancelled-bg:#eceef2}
@media (prefers-color-scheme:dark){:root{--bg:#12161c;--card:#1a2029;--text:#e6e9ee;--muted:#9aa5b5;--line:#2b3340;--accent:#6c9cff;--track:#2b3340;
--working:#8fb6ff;--working-bg:#1c2f52;--waiting:#f2c867;--waiting-bg:#3d3110;--pr:#79d9a0;--pr-bg:#153524;--failed:#ff9c94;--failed-bg:#472020;--cancelled:#aab3c0;--cancelled-bg:#2a313c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1180px;margin:0 auto;padding:24px 20px 48px}
header{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:4px 16px;margin-bottom:18px}
h1{font-size:20px;margin:0}
h2{font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin:0 0 10px}
.muted{color:var(--muted)}
.small{font-size:13px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px;margin-bottom:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px}
.figure{font-size:26px;font-weight:650;font-variant-numeric:tabular-nums}
.meter{height:8px;border-radius:4px;background:var(--track);overflow:hidden;margin:10px 0 6px}
.meter span{display:block;height:100%;background:var(--accent)}
.meter .over{background:var(--failed)}
.bars{display:flex;align-items:flex-end;gap:3px;height:72px}
.bars span{flex:1;min-width:2px;background:var(--accent);border-radius:2px 2px 0 0}
.bars .zero{background:var(--track)}
.axis{display:flex;justify-content:space-between;margin-top:6px}
nav{display:flex;flex-wrap:wrap;gap:8px;margin:20px 0 12px}
nav a{padding:5px 12px;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--text);text-decoration:none;font-size:14px}
nav a[aria-current]{border-color:var(--accent);color:var(--accent);font-weight:600}
nav b{font-variant-numeric:tabular-nums;font-weight:600;margin-left:4px}
.scroll{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:10px}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:10px 14px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);white-space:nowrap}
tr:last-child td{border-bottom:0}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td.when{white-space:nowrap}
.title{overflow-wrap:anywhere}
a{color:var(--accent)}
.key{font-weight:600;white-space:nowrap}
.pill{display:inline-block;padding:2px 10px;border-radius:999px;font-size:13px;font-weight:600;white-space:nowrap}
.s-working{color:var(--working);background:var(--working-bg)}
.s-waiting{color:var(--waiting);background:var(--waiting-bg)}
.s-pr_open{color:var(--pr);background:var(--pr-bg)}
.s-failed{color:var(--failed);background:var(--failed-bg)}
.s-cancelled{color:var(--cancelled);background:var(--cancelled-bg)}
.empty{padding:36px 18px;text-align:center}
.notice{margin:12px 2px 0}
`;

function head(title: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${REFRESH_SECONDS}">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>`;
}

function ticketRow(ticket: DashboardTicket, settings: PageSettings, now: Date, at: (date: Date) => string): string {
  const jira = `${settings.jiraBaseUrl}/browse/${encodeURIComponent(ticket.key)}`;
  const title = ticket.summary?.trim() ? `<div class="title">${escapeHtml(ticket.summary.trim())}</div>` : "";
  const reason = ticket.state === "FAILED" ? shortReason(ticket.failureReason) : "";

  const details: string[] = [];
  if (ticket.state === "WORKING") {
    if (ticket.runStartedAt) details.push(`current run going for ${duration(now.getTime() - ticket.runStartedAt.getTime())}`);
    details.push(`${ticket.fixRoundsUsed} fix round${ticket.fixRoundsUsed === 1 ? "" : "s"} used`);
  }
  if (reason) details.push(escapeHtml(reason));

  const active = ticket.state === "WORKING" || ticket.state === "WAITING";
  const attempt = active ? `<div class="muted small">${usd(ticket.attemptCostUsd)} of ${usd(settings.ticketCostCapUsd)} cap since claimed</div>` : "";
  const pullRequest = webLink(ticket.prUrl);

  return `<tr>
<td><a class="key" href="${escapeHtml(jira)}" rel="noreferrer">${escapeHtml(ticket.key)}</a>${title}</td>
<td><span class="pill s-${stateParam(ticket.state)}">${STATE_NAMES[ticket.state]}</span>${details.map((detail) => `<div class="muted small">${detail}</div>`).join("")}</td>
<td class="num">${usd(ticket.totalCostUsd)}<div class="muted small">${ticket.runCount} run${ticket.runCount === 1 ? "" : "s"}</div>${attempt}</td>
<td>${pullRequest ? `<a href="${escapeHtml(pullRequest)}" rel="noreferrer">Pull request</a>` : `<span class="muted">–</span>`}</td>
<td class="when" title="${escapeHtml(at(ticket.claimedAt))}">${ago(ticket.claimedAt, now)}</td>
<td class="when" title="${escapeHtml(at(ticket.updatedAt))}">${ago(ticket.updatedAt, now)}</td>
</tr>`;
}

/** The whole page, from one snapshot. Nothing here reads anything else. */
export function renderPage(snapshot: Snapshot, settings: PageSettings): string {
  const now = snapshot.readAt;
  const at = clock(settings.budgetTimeZone);
  const total = TICKET_STATES.reduce((sum, state) => sum + snapshot.counts[state], 0);
  const matching = snapshot.filter ? snapshot.counts[snapshot.filter] : total;

  const share = Math.min(100, (snapshot.monthSpendUsd / settings.monthlyCostCapUsd) * 100);
  const month = new Intl.DateTimeFormat("en-GB", { timeZone: settings.budgetTimeZone, month: "long", year: "numeric" }).format(now);
  const highest = Math.max(...snapshot.days.map((day) => day.spendUsd), 0);
  const bars = snapshot.days
    .map((day) => {
      const height = highest > 0 && day.spendUsd > 0 ? Math.max(4, Math.round((day.spendUsd / highest) * 100)) : 3;
      return `<span${day.spendUsd > 0 ? "" : ' class="zero"'} style="height:${height}%" title="${escapeHtml(day.day)}: ${usd(day.spendUsd)}"></span>`;
    })
    .join("");
  const periodSpend = snapshot.days.reduce((sum, day) => sum + day.spendUsd, 0);

  const filters = [
    `<a href="/"${snapshot.filter === null ? ' aria-current="page"' : ""}>All<b>${total}</b></a>`,
    ...TICKET_STATES.map(
      (state) => `<a href="/?state=${stateParam(state)}"${snapshot.filter === state ? ' aria-current="page"' : ""}>${STATE_NAMES[state]}<b>${snapshot.counts[state]}</b></a>`,
    ),
  ].join("");

  let list: string;
  if (total === 0) {
    list = `<div class="card empty muted">The agent has not picked up any ticket yet.</div>`;
  } else if (snapshot.tickets.length === 0) {
    list = `<div class="card empty muted">No ticket is in this state.</div>`;
  } else {
    list = `<div class="scroll"><table>
<thead><tr><th>Ticket</th><th>State</th><th class="num">Spend</th><th>Pull request</th><th>Claimed</th><th>Last changed</th></tr></thead>
<tbody>
${snapshot.tickets.map((ticket) => ticketRow(ticket, settings, now, at)).join("\n")}
</tbody></table></div>`;
  }
  const leftOut =
    snapshot.tickets.length > 0 && matching > snapshot.tickets.length
      ? `<p class="notice muted small">Showing the ${snapshot.tickets.length} most recently changed of ${matching} tickets; older ones are left out.</p>`
      : "";

  return `${head("AI coding agent")}
<body>
<main>
<header>
<h1>AI coding agent</h1>
<div class="muted small">Data read ${escapeHtml(at(now))} (${escapeHtml(settings.budgetTimeZone)}) · reloads every ${REFRESH_SECONDS} seconds</div>
</header>
<section class="cards">
<div class="card">
<h2>Spend in ${escapeHtml(month)}</h2>
<div class="figure">${usd(snapshot.monthSpendUsd)} <span class="muted small">of ${usd(settings.monthlyCostCapUsd)}</span></div>
<div class="meter"><span${snapshot.monthSpendUsd >= settings.monthlyCostCapUsd ? ' class="over"' : ""} style="width:${share.toFixed(1)}%"></span></div>
<div class="muted small">${share.toFixed(0)}% of the monthly cap</div>
</div>
<div class="card">
<h2>Spend of all time</h2>
<div class="figure">${usd(snapshot.allTimeSpendUsd)}</div>
<div class="muted small">${total} ticket${total === 1 ? "" : "s"} picked up</div>
</div>
<div class="card">
<h2>Spend per day, last ${snapshot.days.length} days</h2>
<div class="bars" role="img" aria-label="${usd(periodSpend)} in the last ${snapshot.days.length} days, at most ${usd(highest)} on one day">${bars}</div>
<div class="axis muted small"><span>${escapeHtml(snapshot.days[0]?.day ?? "")}</span><span>highest day ${usd(highest)}</span><span>${escapeHtml(snapshot.days.at(-1)?.day ?? "")}</span></div>
</div>
</section>
<nav aria-label="Filter tickets by state">${filters}</nav>
${list}
${leftOut}
</main>
</body>
</html>
`;
}

/** A page for when the data cannot be read. Only a fixed sentence: never the error or connection details. */
export function renderErrorPage(message: string): string {
  return `${head("AI coding agent: unavailable")}
<body>
<main>
<header><h1>AI coding agent</h1></header>
<div class="card empty">
<p><strong>The dashboard cannot show its data right now.</strong></p>
<p class="muted">${escapeHtml(message)}</p>
<p class="muted small">This page tries again every ${REFRESH_SECONDS} seconds.</p>
</div>
</main>
</body>
</html>
`;
}
