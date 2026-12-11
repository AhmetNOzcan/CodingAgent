import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixPrompt } from "../agent/prompts.js";
import type { RunEnd } from "../agent/runner.js";
import { STATE_LABELS } from "../config.js";
import type { JiraIssue } from "../jira/client.js";
import { readWorkspaceMembers, refusedDependencyChange, type WorkspaceMembers } from "../policy/dependencies.js";
import type { GateFailure } from "./gate.js";
import { codeBlock, comment, syncLabel, type Services } from "./services.js";

export type DeliveryResult =
  /** A pull request exists for the work and the ticket says so. */
  | { kind: "delivered"; prUrl: string; created: boolean }
  /** Delivery was refused; the ticket must fail with this reason. */
  | { kind: "failed"; reason: string }
  /** A fix round ended in something other than `finished` (a question, a stop, an error). */
  | { kind: "agent"; end: RunEnd };

export interface DeliveryInput {
  issue: JiraIssue;
  worktree: string;
  branch: string;
  /** The agent's summary of the change. */
  summary: string;
  /** Resumes the ticket's agent session with a prompt. */
  runAgent: (prompt: string) => Promise<RunEnd>;
  /** True once the ticket was cancelled or the service is stopping; nothing is pushed after that. */
  stopped?: () => boolean;
}

/** Thrown when delivery is abandoned because the ticket was cancelled or the service is stopping. */
export class DeliveryStopped extends Error {
  constructor() {
    super("Delivery stopped before anything was pushed");
    this.name = "DeliveryStopped";
  }
}

const isDependencyFile = (path: string): boolean => /(^|\/)pubspec\.(yaml|lock)$/.test(path);
/** A workspace member's manifest; the root one is never changeable. */
const isMemberManifest = (path: string): boolean => /\/pubspec\.yaml$/.test(path);

interface ChangeCheck {
  /** Protected files the agent changed, with the reason where there is one beyond "protected". */
  violations: Array<{ file: string; reason?: string }>;
  /** True when an accepted `pubspec.yaml` change is present. */
  dependenciesChanged: boolean;
}

function protectedReason(violations: ChangeCheck["violations"]): string {
  const list = violations.map(({ file, reason }) => `- ${file}${reason ? ` (${reason})` : ""}`).join("\n");
  const dependency = violations.some(({ file }) => isDependencyFile(file))
    ? "The only dependency change the agent may make is adding a dependency on another package of this workspace. "
    : "";
  return `${dependency}The changes touch protected files, so nothing was pushed:\n${list}`;
}

/**
 * Protected files among the agent's current changes. A member's
 * `pubspec.yaml` is let through when it only adds dependencies on workspace
 * members, judged against the last commit.
 */
async function checkChanges(services: Pick<Services, "workspace" | "protectedPaths">, worktree: string): Promise<ChangeCheck> {
  const check: ChangeCheck = { violations: [], dependenciesChanged: false };
  let members: WorkspaceMembers | undefined;
  for (const file of services.protectedPaths.filter(await services.workspace.changedFiles(worktree))) {
    const before = isMemberManifest(file) ? await services.workspace.fileAtHead(worktree, file) : null;
    const path = join(worktree, file);
    // A new manifest, a deleted one, or a link is never accepted.
    if (before === null || !existsSync(path) || lstatSync(path).isSymbolicLink()) {
      check.violations.push({ file });
      continue;
    }
    members ??= await readWorkspaceMembers((memberPath) => services.workspace.fileAtHead(worktree, memberPath));
    const reason = refusedDependencyChange(before, readFileSync(path, "utf8"), members);
    if (reason === null) check.dependenciesChanged = true;
    else check.violations.push({ file, reason });
  }
  return check;
}

const RESOLVE_COMMAND = "flutter pub get --offline";

function gateReason(failures: GateFailure[], rounds: number): string {
  const outputs = failures.map((failure) => `${failure.command}\n${codeBlock(failure.output, 3000)}`).join("\n\n");
  return `The repository's checks still fail after ${rounds} fix round${rounds === 1 ? "" : "s"}.\n\n${outputs}`;
}

/**
 * Turns finished work into a pull request: protected path check, the check
 * gate with fix rounds, protected path check again, commit and push by the
 * service, find or create the pull request, then the ticket comment, the
 * `ai-pr-open` label, and worktree removal.
 */
export async function deliver(services: Services, input: DeliveryInput): Promise<DeliveryResult> {
  const { issue, worktree, branch } = input;
  const key = issue.key;
  const maxRounds = services.config.limits.fixRounds;
  let summary = input.summary;

  for (;;) {
    // Before anything unsandboxed runs on the agent's files, and again after every fix round.
    const check = await checkChanges(services, worktree);
    if (check.violations.length > 0) return { kind: "failed", reason: protectedReason(check.violations) };
    if (input.stopped?.()) throw new DeliveryStopped();

    let failures: GateFailure[] = [];
    if (check.dependenciesChanged) {
      // The checks must see the accepted dependencies as the service resolves them, not as the agent left them.
      const resolved = await services.workspace.refreshDependencies(worktree);
      if (!resolved.ok) failures = [{ command: RESOLVE_COMMAND, output: resolved.output }];
    }
    if (failures.length === 0) failures = await services.gate(worktree);
    if (failures.length === 0) break;
    const ticket = await services.tickets.get(key);
    const used = ticket?.fixRoundsUsed ?? maxRounds;
    if (used >= maxRounds) return { kind: "failed", reason: gateReason(failures, used) };
    await services.tickets.useFixRound(key);
    services.log.info({ ticket: key, round: used + 1, failing: failures.map((failure) => failure.command) }, "checks failed; starting a fix round");
    const end = await input.runAgent(fixPrompt(failures));
    if (end.kind !== "finished") return { kind: "agent", end };
    summary = end.summary;
  }

  if (input.stopped?.()) throw new DeliveryStopped();
  const changed = await services.workspace.changedFiles(worktree);
  const commit = await services.workspace.commit(worktree, changed, `${key}: ${issue.summary}`);
  const unpushed = await services.workspace.hasUnpushedCommits(worktree, branch);
  if (unpushed) await services.workspace.push(worktree, branch);

  let pullRequest = await services.ado.findActivePullRequest(branch);
  const created = pullRequest === null;
  if (pullRequest === null) {
    if (commit === null && !unpushed) return { kind: "failed", reason: "The agent reported the work finished but changed nothing, and the branch has no open pull request." };
    pullRequest = await services.ado.createPullRequest({
      sourceBranch: branch,
      targetBranch: services.config.repo.baseBranch,
      title: `${key}: ${issue.summary}`,
      description: `${summary}\n\nJira ticket: ${services.config.jira.baseUrl.replace(/\/+$/, "")}/browse/${key}\n\nOpened by the AI coding agent.`,
    });
  }

  const text = created
    ? `Pull request opened: ${pullRequest.url}\n\n${summary}`
    : unpushed
      ? `Pull request updated with new changes: ${pullRequest.url}\n\n${summary}`
      : `No further changes were needed; the pull request is unchanged: ${pullRequest.url}\n\n${summary}`;
  const posted = await comment(services, key, `${text}\n\nTo request changes, describe them in a comment and remove the label ${STATE_LABELS.prOpen}.`);
  await services.tickets.toPrOpen(key, pullRequest.url, posted.created);
  await syncLabel(services, key, STATE_LABELS.prOpen);
  await services.workspace.remove(key);
  services.log.info({ ticket: key, pullRequest: pullRequest.url, created }, "delivered");
  return { kind: "delivered", prUrl: pullRequest.url, created };
}
