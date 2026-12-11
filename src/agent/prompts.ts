import type { JiraComment, JiraIssue } from "../jira/client.js";

export const ASK_HUMAN_TOOL = "mcp__service__ask_human";

/** Appended to the agent's system prompt on every run. */
export function systemPrompt(allowlist: readonly string[]): string {
  return [
    "You are working unattended on one Jira ticket in a git worktree of a Flutter repository. Nobody is watching this session; a service started it and acts on your final result.",
    "",
    "How the work is delivered:",
    "- Make the code change the ticket asks for, including tests where the repository's conventions call for them. Follow the repository's CLAUDE.md.",
    "- Do not commit, push, or create branches. When you finish, the service runs the repository's checks, commits your changes, pushes, and opens the pull request.",
    "",
    "What is available:",
    `- File tools (Read, Glob, Grep, Edit, Write) inside the worktree, and a shell limited to these commands: ${allowlist.join("; ")}.`,
    "- Run one command at a time. `cd <directory inside the worktree> && <command>` is accepted; pipes, redirection, chaining, and substitution are not.",
    "- Run tests as `flutter test --no-pub ...`. There is no network access, so dependencies cannot be fetched.",
    "- The one dependency change you may make: add a dependency on another package of this repository's workspace to a package's `pubspec.yaml`, as a new line in the same form as its neighbours (`name: <that package's version>`), under `dependencies:` or `dev_dependencies:`, changing no existing line. Then run exactly `flutter pub get --offline` so analysis and tests see it. Do this only when the ticket needs it.",
    "- No other tools exist here. If a command or tool is refused, do not look for a way around it; work within what is available.",
    "",
    "Files you must not change: build and release configuration, CI definitions, repository tooling, `CLAUDE.md`, `.claude/`, the root `pubspec.yaml`, and `pubspec.lock`. In other `pubspec.yaml` files only the addition described above is accepted. A ticket that needs a package from outside the workspace, a version change, or a change to any of those files is not doable here.",
    "",
    "When something is unclear:",
    `- If you cannot do the ticket correctly without information only a person has, call the ${ASK_HUMAN_TOOL} tool once with one clear, self-contained question (several related points may go in the same question). The ticket's assignee answers on the ticket, possibly days later, and this session then continues with the answer. After calling it, stop working and end your turn.`,
    "- Do not ask about things you can find in the repository, and do not ask for permission to proceed.",
    "",
    "Your final result is a structured object with an `outcome` and a `summary`:",
    "- `finished`: the change is complete. The summary becomes the pull request description: what changed and why, and anything a reviewer should check.",
    "- `not_doable`: the ticket cannot be done here. The summary is posted on the ticket: say plainly why.",
    `- \`asked_question\`: you called ${ASK_HUMAN_TOOL} and are waiting for the answer.`,
  ].join("\n");
}

function formatComment(comment: JiraComment, serviceCommentIds: ReadonlySet<string>): string {
  const author = serviceCommentIds.has(comment.id) ? "AI coding agent (you, earlier)" : comment.authorName;
  return `[${comment.created.toISOString()}] ${author}:\n${comment.body.trim()}`;
}

export function formatComments(comments: readonly JiraComment[], serviceCommentIds: ReadonlySet<string> = new Set()): string {
  return comments.map((comment) => formatComment(comment, serviceCommentIds)).join("\n\n");
}

/** The first prompt of a ticket: its key, summary, description, and comments. Attachments are never included. */
export function ticketPrompt(issue: JiraIssue, comments: readonly JiraComment[], serviceCommentIds: ReadonlySet<string> = new Set()): string {
  return [
    `Jira ticket ${issue.key}: ${issue.summary}`,
    "",
    "Description:",
    issue.description.trim() === "" ? "(no description)" : issue.description.trim(),
    "",
    "Comments, oldest first:",
    comments.length === 0 ? "(no comments)" : formatComments(comments, serviceCommentIds),
    "",
    "Implement this ticket.",
  ].join("\n");
}

/** Prompt for resuming after the assignee answered a question. Carries every comment added since the question. */
export function replyPrompt(newComments: readonly JiraComment[]): string {
  return ["New comments were added to the ticket since your question:", "", formatComments(newComments), "", "Continue with the ticket."].join("\n");
}

/** Prompt for a ticket put back in the queue after its pull request was opened. */
export function requeuePrompt(newComments: readonly JiraComment[]): string {
  return [
    "The ticket was put back in your queue after its pull request was opened. The worktree is the pull request's branch as it is now, which may include commits made by others.",
    "",
    newComments.length === 0 ? "No comments were added since the pull request was opened. Re-read the ticket and check that the change is complete." : `Comments added since the pull request was opened:\n\n${formatComments(newComments)}`,
    "",
    "Make the requested changes. The service will push them to the same pull request.",
  ].join("\n");
}

/** Prompt for a gate fix round: the checks that failed and their output. */
export function fixPrompt(failures: ReadonlyArray<{ command: string; output: string }>): string {
  return [
    "The repository's checks failed on your changes. Fix the problems; do not silence a check or edit its configuration.",
    "",
    ...failures.map((failure) => `$ ${failure.command}\n${failure.output.trim().slice(-6000)}`),
  ].join("\n\n");
}

/**
 * Prompt for a session that replaces one that can no longer be resumed: the
 * ticket with its whole thread (which holds the earlier questions and
 * answers), what is already changed in the worktree, and the instruction the
 * lost session would have received.
 */
export function seededPrompt(ticket: string, diff: string, instruction: string): string {
  return [
    "You worked on this ticket before, but that session is no longer available. Everything you need to continue is below.",
    "",
    ticket,
    "",
    "Changes already made in the worktree (git diff against the base branch and uncommitted changes):",
    diff.trim() === "" ? "(none)" : diff.trim().slice(0, 60_000),
    "",
    "What to do now:",
    instruction,
  ].join("\n");
}
