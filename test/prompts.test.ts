import { describe, expect, it } from "vitest";
import { DEFAULT_COMMAND_ALLOWLIST } from "../src/config.js";
import { fixPrompt, replyPrompt, requeuePrompt, seededPrompt, systemPrompt, ticketPrompt } from "../src/agent/prompts.js";
import type { JiraComment, JiraIssue } from "../src/jira/client.js";

// A ticket as Jira returns it, with fields the service never forwards.
const issue = {
  key: "THUB-1",
  summary: "Show the fee on the order ticket",
  description: "The fee is missing.\n\nSee the attached mock-up.",
  labels: ["aiagent"],
  assigneeAccountId: "acc-dev",
  assigneeName: "Dev",
  status: "To Do",
  attachment: [{ filename: "mockup.png", content: "https://example.atlassian.net/secure/attachment/1/mockup.png" }],
} as JiraIssue;
const comments: JiraComment[] = [
  { id: "1", authorAccountId: "acc-po", authorName: "Product Owner", body: "Use the brokerage fee, not the exchange fee.", created: new Date("2026-12-01T09:00:00Z") },
  { id: "2", authorAccountId: "acc-dev", authorName: "Dev", body: "_Automated comment from the AI coding agent._\n\nWhich screen?", created: new Date("2026-12-02T09:00:00Z") },
  { id: "3", authorAccountId: "acc-dev", authorName: "Dev", body: "The equity order ticket.", created: new Date("2026-12-02T10:00:00Z") },
];

describe("prompts", () => {
  it("renders the ticket with key, summary, description, and comments with authors, and no attachments", () => {
    const prompt = ticketPrompt(issue, comments, new Set(["2"]));
    expect(prompt).toMatchInlineSnapshot(`
      "Jira ticket THUB-1: Show the fee on the order ticket

      Description:
      The fee is missing.

      See the attached mock-up.

      Comments, oldest first:
      [2026-12-01T09:00:00.000Z] Product Owner:
      Use the brokerage fee, not the exchange fee.

      [2026-12-02T09:00:00.000Z] AI coding agent (you, earlier):
      _Automated comment from the AI coding agent._

      Which screen?

      [2026-12-02T10:00:00.000Z] Dev:
      The equity order ticket.

      Implement this ticket."
    `);
    expect(prompt).not.toMatch(/mockup\.png|secure\/attachment/);
  });

  it("renders an empty ticket", () => {
    const prompt = ticketPrompt({ ...issue, description: "" }, []);
    expect(prompt).toContain("(no description)");
    expect(prompt).toContain("(no comments)");
  });

  it("tells the agent how to work in this environment", () => {
    const prompt = systemPrompt(DEFAULT_COMMAND_ALLOWLIST);
    expect(prompt).toContain("mcp__service__ask_human");
    expect(prompt).toContain("`not_doable`");
    expect(prompt).toContain("flutter test --no-pub");
    expect(prompt).toMatch(/Do not commit, push/);
    expect(prompt).toMatch(/add a dependency on another package of this repository's workspace/);
    expect(prompt).toContain("exactly `flutter pub get --offline`");
    expect(prompt).toMatch(/package from outside the workspace.*not doable/);
    expect(prompt).toMatch(/No other tools exist/);
    for (const command of DEFAULT_COMMAND_ALLOWLIST) expect(prompt).toContain(command);
  });

  it("passes every new comment on a reply and on a re-queue", () => {
    expect(replyPrompt(comments.slice(0, 1).concat(comments.slice(2)))).toMatch(/Product Owner:[\s\S]*Dev:\nThe equity order ticket\./);
    expect(requeuePrompt(comments.slice(2))).toMatch(/same pull request/);
    expect(requeuePrompt([])).toMatch(/No comments were added/);
  });

  it("builds fix and seeded prompts", () => {
    expect(fixPrompt([{ command: "dart analyze", output: "error - lib/a.dart:1" }])).toContain("$ dart analyze\nerror - lib/a.dart:1");
    const seeded = seededPrompt(ticketPrompt(issue, comments), "diff --git a/lib/a.dart", "Continue with the ticket.");
    expect(seeded).toMatch(/no longer available[\s\S]*THUB-1[\s\S]*Which screen\?[\s\S]*diff --git a\/lib\/a\.dart[\s\S]*Continue with the ticket\./);
  });
});
