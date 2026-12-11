import { ALL_STATE_LABELS, type StateLabel } from "../config.js";
import type { JiraClient, JiraComment, JiraIssue } from "./client.js";

/** First line of every comment the service posts, so readers can see it was not written by a person. */
export const AUTOMATED_PREFIX = "_Automated comment from the AI coding agent._";

export function automatedBody(text: string): string {
  return `${AUTOMATED_PREFIX}\n\n${text}`;
}

export function stateLabelsOf(issue: Pick<JiraIssue, "labels">): StateLabel[] {
  return ALL_STATE_LABELS.filter((label) => issue.labels.includes(label));
}

/** Why a ticket found by the search is not picked up, or null if it is eligible. */
export function ineligibleReason(issue: JiraIssue, triggerLabel: string): "no_trigger" | "has_state_label" | "unassigned" | null {
  if (!issue.labels.includes(triggerLabel)) return "no_trigger";
  if (stateLabelsOf(issue).length > 0) return "has_state_label";
  if (issue.assigneeAccountId === null) return "unassigned";
  return null;
}

export function isEligible(issue: JiraIssue, triggerLabel: string): boolean {
  return ineligibleReason(issue, triggerLabel) === null;
}

/**
 * Makes `label` the ticket's only service state label (or removes them all
 * when `label` is null). The trigger label and every label the service does
 * not own are left alone.
 */
export async function setStateLabel(client: Pick<JiraClient, "updateLabels">, issue: Pick<JiraIssue, "key" | "labels">, label: StateLabel | null): Promise<void> {
  const remove = stateLabelsOf(issue).filter((present) => present !== label);
  const add = label !== null && !issue.labels.includes(label) ? [label] : [];
  await client.updateLabels(issue.key, { add, remove });
}

export interface ReplyCheck {
  /** Comments added after `since` that the service did not post, oldest first. */
  newComments: JiraComment[];
  /** True when at least one of them was written by the ticket's current assignee. */
  assigneeReplied: boolean;
}

/**
 * Finds what was said on a ticket since a point in time.
 *
 * The service's own comments are recognised by their recorded ids, not by
 * author: the service may post with the same account as the assignee.
 */
export function checkReplies(comments: JiraComment[], since: Date, assigneeAccountId: string | null, serviceCommentIds: ReadonlySet<string>): ReplyCheck {
  const newComments = comments
    .filter((comment) => comment.created.getTime() > since.getTime() && !serviceCommentIds.has(comment.id))
    .sort((a, b) => a.created.getTime() - b.created.getTime());
  const assigneeReplied = assigneeAccountId !== null && newComments.some((comment) => comment.authorAccountId === assigneeAccountId);
  return { newComments, assigneeReplied };
}

/**
 * Posts a comment as the service: marks it as automated and records its id
 * before returning, so it can never be read back as a human reply.
 */
export async function postServiceComment(
  client: Pick<JiraClient, "addComment">,
  store: { recordServiceComment(key: string, commentId: string): Promise<void> },
  key: string,
  text: string,
): Promise<JiraComment> {
  const comment = await client.addComment(key, automatedBody(text));
  await store.recordServiceComment(key, comment.id);
  return comment;
}
