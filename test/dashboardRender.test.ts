import { describe, expect, it } from "vitest";
import type { DashboardTicket, Snapshot } from "../src/dashboard/queries.js";
import { escapeHtml, parseStateParam, REASON_LIMIT, renderErrorPage, renderPage, shortReason, webLink, type PageSettings } from "../src/dashboard/render.js";

const settings: PageSettings = { jiraBaseUrl: "https://example.atlassian.net", monthlyCostCapUsd: 200, ticketCostCapUsd: 10, budgetTimeZone: "UTC" };
const readAt = new Date("2026-12-11T12:00:00Z");

function ticket(over: Partial<DashboardTicket> = {}): DashboardTicket {
  return {
    key: "THUB-1",
    summary: "Add retry to order sync",
    state: "PR_OPEN",
    claimedAt: new Date("2026-12-11T09:00:00Z"),
    updatedAt: new Date("2026-12-11T11:30:00Z"),
    prUrl: null,
    failureReason: null,
    fixRoundsUsed: 0,
    attemptCostUsd: 0,
    totalCostUsd: 0,
    runCount: 0,
    runStartedAt: null,
    ...over,
  };
}

function snapshot(tickets: DashboardTicket[], over: Partial<Snapshot> = {}): Snapshot {
  const counts = { WORKING: 0, WAITING: 0, PR_OPEN: 0, FAILED: 0, CANCELLED: 0 };
  for (const t of tickets) counts[t.state]++;
  const days = Array.from({ length: 30 }, (_, i) => ({ day: new Date(Date.UTC(2026, 10, 12 + i)).toISOString().slice(0, 10), spendUsd: 0 }));
  return { readAt, filter: null, tickets, counts, monthSpendUsd: 0, allTimeSpendUsd: 0, days, ...over };
}

const page = (tickets: DashboardTicket[], over: Partial<Snapshot> = {}): string => renderPage(snapshot(tickets, over), settings);
/** The table row of a ticket. */
const row = (html: string, key: string): string => html.split("<tr>").find((part) => part.includes(`>${key}</a>`)) ?? "";

describe("dashboard page", () => {
  it("lists a ticket with its key linked to Jira, title, state in words, and spend", () => {
    const html = page([ticket({ totalCostUsd: 3.756, runCount: 2 })]);
    const r = row(html, "THUB-1");
    expect(r).toContain('<a class="key" href="https://example.atlassian.net/browse/THUB-1" rel="noreferrer">THUB-1</a>');
    expect(r).toContain("Add retry to order sync");
    expect(r).toContain("Pull request open");
    expect(r).toContain("$3.76");
    expect(r).toContain("2 runs");
    expect(r).toContain("3 h ago");
    expect(r).toContain("30 min ago");
    // Not being worked on: nothing is shown against the per-ticket cap.
    expect(r).not.toContain("cap since claimed");
  });

  it("shows a working ticket with its run's duration, fix rounds, and spend against the cap", () => {
    const r = row(page([ticket({ state: "WORKING", runStartedAt: new Date("2026-12-11T11:42:00Z"), fixRoundsUsed: 1, attemptCostUsd: 2, totalCostUsd: 6, runCount: 3 })]), "THUB-1");
    expect(r).toContain(">Working<");
    expect(r).toContain("current run going for 18 min");
    expect(r).toContain("1 fix round used");
    expect(r).toContain("$6.00");
    expect(r).toContain("$2.00 of $10.00 cap since claimed");
  });

  it("shows a waiting ticket against the cap but without a run", () => {
    const r = row(page([ticket({ state: "WAITING", attemptCostUsd: 0.88, totalCostUsd: 0.88, runCount: 1 })]), "THUB-1");
    expect(r).toContain("Waiting for an answer");
    expect(r).toContain("$0.88 of $10.00 cap since claimed");
    expect(r).not.toContain("current run");
  });

  it("shows the key alone for a ticket without a recorded title", () => {
    const r = row(page([ticket({ summary: null })]), "THUB-1");
    expect(r).toContain(">THUB-1</a>");
    expect(r).not.toContain('class="title"');
    expect(row(page([ticket({ summary: "   " })]), "THUB-1")).not.toContain('class="title"');
  });

  it("shows markup in a title, a key, or a reason as text", () => {
    const html = page([
      ticket({ key: 'X"><script>alert(1)</script>', summary: '<script>alert("x")</script> & <img src=x onerror=alert(1)>' }),
      ticket({ key: "THUB-2", state: "FAILED", failureReason: "<b onmouseover=alert(1)>bold</b>" }),
    ]);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b onmouseover");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;b onmouseover=alert(1)&gt;bold&lt;/b&gt;");
    // The key cannot break out of the link to Jira either.
    expect(html).toContain('href="https://example.atlassian.net/browse/X%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E"');
  });

  it("links a pull request only when it is a web address", () => {
    expect(row(page([ticket({ prUrl: "https://ado.example.com/c/p/_git/r/pullrequest/41" })]), "THUB-1")).toContain(
      '<a href="https://ado.example.com/c/p/_git/r/pullrequest/41" rel="noreferrer">Pull request</a>',
    );
    for (const prUrl of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "//evil.example/x", "ado.example.com/pr/1", " https://x.example", "http://", ""]) {
      const r = row(page([ticket({ prUrl })]), "THUB-1");
      expect(r, prUrl).not.toContain("Pull request</a>");
      expect(r, prUrl).not.toContain("javascript:");
    }
    expect(webLink("HTTPS://ado.example.com/a b")).toBe("https://ado.example.com/a%20b");
    expect(webLink(null)).toBeNull();
  });

  it("shows only the first line of a failure reason, without the check output", () => {
    const reason = `The repository's checks still fail after 3 fix rounds.\n\ndart analyze\n{noformat}\nerror - lib/secret_feature.dart:12:5 - Undefined name 'apiKey'\n{noformat}`;
    const r = row(page([ticket({ state: "FAILED", failureReason: reason })]), "THUB-1");
    expect(r).toContain("The repository&#39;s checks still fail after 3 fix rounds.");
    expect(r).not.toContain("secret_feature");
    expect(r).not.toContain("noformat");
    expect(r).not.toContain("dart analyze");
  });

  it("cuts a long first line and ignores leading blank lines", () => {
    const long = `\n\n${"x".repeat(500)}\nsecond line`;
    expect(shortReason(long)).toHaveLength(REASON_LIMIT);
    expect(shortReason(long).endsWith("…")).toBe(true);
    expect(shortReason("  one line  ")).toBe("one line");
    expect(shortReason(null)).toBe("");
  });

  it("does not show an old failure reason on a ticket that is no longer failed", () => {
    expect(row(page([ticket({ state: "WORKING", failureReason: "Earlier failure" })]), "THUB-1")).not.toContain("Earlier failure");
  });

  it("says so when nothing was picked up, and when a state has no ticket", () => {
    const empty = page([]);
    expect(empty).toContain("The agent has not picked up any ticket yet.");
    expect(empty).not.toContain("<table");
    const filtered = renderPage({ ...snapshot([ticket()]), tickets: [], filter: "FAILED" }, settings);
    expect(filtered).toContain("No ticket is in this state.");
    expect(filtered).not.toContain("has not picked up");
  });

  it("shows the count of every state as a filter and marks the selected one", () => {
    const tickets = [ticket({ key: "A-1", state: "FAILED" }), ticket({ key: "A-2", state: "FAILED" }), ticket({ key: "A-3" })];
    const all = page(tickets);
    expect(all).toContain('<a href="/" aria-current="page">All<b>3</b></a>');
    expect(all).toContain('<a href="/?state=failed">Failed<b>2</b></a>');
    expect(all).toContain('<a href="/?state=pr_open">Pull request open<b>1</b></a>');
    expect(all).toContain('<a href="/?state=working">Working<b>0</b></a>');
    const failed = renderPage({ ...snapshot(tickets), tickets: tickets.slice(0, 2), filter: "FAILED" }, settings);
    expect(failed).toContain('<a href="/?state=failed" aria-current="page">Failed<b>2</b></a>');
    expect(failed).toContain('<a href="/">All<b>3</b></a>');
    expect(row(failed, "A-3")).toBe("");
  });

  it("says when older tickets are left out", () => {
    const shown = [ticket({ key: "A-1" }), ticket({ key: "A-2" })];
    const cut = renderPage({ ...snapshot(shown), counts: { WORKING: 0, WAITING: 0, PR_OPEN: 205, FAILED: 3, CANCELLED: 0 } }, settings);
    expect(cut).toContain("Showing the 2 most recently changed of 208 tickets; older ones are left out.");
    const cutFiltered = renderPage({ ...snapshot(shown), filter: "PR_OPEN", counts: { WORKING: 0, WAITING: 0, PR_OPEN: 205, FAILED: 3, CANCELLED: 0 } }, settings);
    expect(cutFiltered).toContain("of 205 tickets");
    expect(page(shown)).not.toContain("left out");
  });

  it("shows the month against the cap, the total, and every day", () => {
    const days = snapshot([]).days.map((day, i) => ({ ...day, spendUsd: i === 29 ? 4 : i === 10 ? 8 : 0 }));
    const html = page([ticket()], { monthSpendUsd: 41.2, allTimeSpendUsd: 310.456, days });
    expect(html).toContain("Spend in December 2026");
    expect(html).toContain("$41.20");
    expect(html).toContain("of $200.00");
    expect(html).toContain("21% of the monthly cap");
    expect(html).toContain("$310.46");
    expect(html.match(/<span[^>]*title="2026-\d\d-\d\d: \$/g)).toHaveLength(30);
    expect(html).toContain('style="height:100%" title="2026-11-22: $8.00"');
    expect(html).toContain('style="height:50%" title="2026-12-11: $4.00"');
    expect(html).toContain('class="zero" style="height:3%" title="2026-11-12: $0.00"');
    expect(html).toContain("highest day $8.00");
  });

  it("marks a month at or over its cap and never draws past the end", () => {
    const html = page([], { monthSpendUsd: 260 });
    expect(html).toContain('<span class="over" style="width:100.0%">');
    expect(html).toContain("100% of the monthly cap");
  });

  it("names the budget's month, not the server's", () => {
    // 11:00 UTC on 31 December is already January in Kiritimati (UTC+14).
    const html = renderPage(snapshot([], { readAt: new Date("2026-12-31T11:00:00Z") }), { ...settings, budgetTimeZone: "Pacific/Kiritimati" });
    expect(html).toContain("Spend in January 2027");
    expect(html).toContain("Data read 1 Jan 2027, 01:00 (Pacific/Kiritimati)");
  });

  it("reloads itself, says when the data was read, and has no script or form", () => {
    const html = page([ticket()]);
    expect(html).toContain('<meta http-equiv="refresh" content="30">');
    expect(html).toContain("Data read 11 Dec 2026, 12:00 (UTC)");
    expect(html).not.toMatch(/<script|<form|<button|<input|onclick=/i);
  });

  it("escapes and parses its small inputs", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
    expect(parseStateParam("failed")).toBe("FAILED");
    expect(parseStateParam(" PR_OPEN ")).toBe("PR_OPEN");
    expect(parseStateParam("nonsense")).toBeNull();
    expect(parseStateParam("")).toBeNull();
    expect(parseStateParam(null)).toBeNull();
  });

  it("renders an error page with a fixed sentence and a reload", () => {
    const html = renderErrorPage("The database cannot be reached.");
    expect(html).toContain("The database cannot be reached.");
    expect(html).toContain('<meta http-equiv="refresh" content="30">');
  });
});
