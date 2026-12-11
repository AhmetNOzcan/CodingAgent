import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asks, createHarness, finished, git, lastCommitFiles, remoteHas, waitFor, type Harness } from "./helpers/harness.js";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  h.jira.add("T-1");
});
afterEach(async () => {
  await h.cleanup();
});

/** One poll, then waits until the agent run it started has begun. */
const pollUntilAgentRuns = async (runs = 1) => {
  await h.poller.tick();
  await waitFor(() => h.agent.calls.length >= runs);
};
const state = async (key = "T-1") => (await h.tickets.get(key))?.state;
const worktree = (key = "T-1") => join(h.config.repo.worktreeDir, key);
const change = (path = "lib/a.dart", content = "// changed\n", summary?: string) => (ctx: Parameters<Parameters<Harness["agent"]["next"]>[0]>[0]) => {
  ctx.write(path, content);
  return finished(summary);
};

describe("delivery", () => {
  it("delivers finished work as a pull request and reports it on the ticket", async () => {
    h.agent.next(change("lib/a.dart", "// changed\n", "Changed a."));
    await h.poll();

    expect(await state()).toBe("PR_OPEN");
    expect(h.jira.labels("T-1")).toEqual(["ai-pr-open", "aiagent"]);
    expect(h.ado.pullRequests).toHaveLength(1);
    expect(h.ado.pullRequests[0]).toMatchObject({ branch: "ai/T-1", target: "main", title: "T-1: Summary of T-1", status: "active" });
    expect(h.ado.pullRequests[0]?.description).toContain("Changed a.");
    expect(h.ado.pullRequests[0]?.description).toContain("https://example.atlassian.net/browse/T-1");
    expect(git(h.origin, "log", "-1", "--format=%an <%ae> %s", "ai/T-1").trim()).toBe("AI Coding Agent <bot@example.invalid> T-1: Summary of T-1");
    expect(lastCommitFiles(h, "ai/T-1")).toEqual(["lib/a.dart"]);
    expect(h.jira.lastComment("T-1")).toContain("https://ado.example.com/pr/1");
    expect(h.jira.lastComment("T-1")).toMatch(/^_Automated comment/);
    expect(existsSync(worktree())).toBe(false);
    expect(await h.tickets.get("T-1")).toMatchObject({ summary: "Summary of T-1", prUrl: "https://ado.example.com/pr/1", worktreePath: null, labelSynced: true });
    // The ticket's workflow is untouched.
    expect(h.jira.issue("T-1")).toMatchObject({ status: "To Do", assigneeAccountId: "acc-dev" });
    // The first prompt is the ticket.
    expect(h.agent.calls[0]?.prompt).toContain("Jira ticket T-1: Summary of T-1");
    expect(h.agent.calls[0]?.prompt).toContain("Description of T-1");
  });

  it("pushes nothing when a protected path is changed", async () => {
    h.agent.next((ctx) => {
      ctx.write("lib/a.dart", "// changed\n");
      ctx.write("tool/verify.sh", "#!/bin/sh\nexit 0 # weakened\n");
      return finished();
    });
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(h.gateCalls).toBe(0);
    expect(remoteHas(h, "ai/T-1")).toBe(false);
    expect(h.ado.pullRequests).toHaveLength(0);
    expect(h.jira.lastComment("T-1")).toContain("- tool/verify.sh");
    expect(h.jira.lastComment("T-1")).toContain("The work was not preserved");
    expect(h.jira.labels("T-1")).toEqual(["ai-failed", "aiagent"]);
  });

  it("pushes nothing when a protected path is touched during a fix round", async () => {
    h.gateResults.push([{ command: "dart analyze", output: "error - lib/a.dart:1" }]);
    h.agent.next(change(), (ctx) => {
      ctx.write("analysis_options.yaml", "analyzer:\n  errors:\n    todo: ignore\n");
      return finished();
    });
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(h.agent.calls[1]?.prompt).toContain("error - lib/a.dart:1");
    expect(remoteHas(h, "ai/T-1")).toBe(false);
    expect(h.ado.pullRequests).toHaveLength(0);
    expect(h.jira.lastComment("T-1")).toContain("- analysis_options.yaml");
  });

  it("fails the ticket on a change to the root dependency manifest", async () => {
    h.agent.next(change("pubspec.yaml", "name: sample\ndependencies:\n  http: any\n"));
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(h.jira.lastComment("T-1")).toContain("The only dependency change the agent may make");
    expect(remoteHas(h, "ai/T-1")).toBe(false);
  });

  const HOME = "packages/home/pubspec.yaml";
  const homeWith = (line: string): string => `name: home\nversion: 0.0.1\nresolution: workspace\n\ndependencies:\n  flutter:\n    sdk: flutter\n  equatable: any\n${line}\n`;

  it("delivers a dependency on another workspace package, resolving offline before the checks", async () => {
    // The stand-in records its arguments and changes the lock file, as a resolution may.
    h.stubFlutter('echo "$*" >> "$(git rev-parse --git-dir)/flutter-calls"; echo "lock by pub" > pubspec.lock');
    h.agent.next((ctx) => {
      ctx.write(HOME, homeWith("  ui: 0.0.1"));
      ctx.write("lib/a.dart", "// uses ui\n");
      return finished();
    });
    await h.poll();
    expect(await state()).toBe("PR_OPEN");
    expect(lastCommitFiles(h, "ai/T-1")).toEqual(["lib/a.dart", HOME]);
    expect(git(h.origin, "show", `ai/T-1:${HOME}`)).toContain("  ui: 0.0.1\n");
    // The lock file the resolution rewrote is neither a violation nor committed.
    expect(git(h.origin, "show", "ai/T-1:pubspec.lock")).toBe("lock v1\n");
    expect(h.gateCalls).toBe(1);
  });

  it.each([
    ["an external package", homeWith("  http: any"), "http is not a package of this workspace"],
    ["a changed existing line", homeWith("  ui: 0.0.1").replace("equatable: any", "equatable: ^2.0.0"), "existing lines were changed or removed"],
    ["a path dependency", homeWith("  ui:\n    path: ../../../elsewhere"), "not a plain `name: version` dependency line"],
    ["another version", homeWith("  ui: 9.9.9"), "ui must be added as `ui: 0.0.1`"],
  ])("fails the ticket on %s in a member's manifest, before the checks run", async (_name, content, reason) => {
    h.agent.next(change(HOME, content));
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(h.jira.lastComment("T-1")).toContain(`- ${HOME} (${reason}`);
    expect(h.gateCalls).toBe(0);
    expect(remoteHas(h, "ai/T-1")).toBe(false);
  });

  it("does not accept a member the agent declared itself", async () => {
    h.agent.next((ctx) => {
      ctx.write("packages/evil/pubspec.yaml", "name: evil\nversion: 0.0.1\n");
      ctx.write(HOME, homeWith("  evil: 0.0.1"));
      return finished();
    });
    await h.poll();
    expect(await state()).toBe("FAILED");
    const comment = h.jira.lastComment("T-1");
    expect(comment).toContain("- packages/evil/pubspec.yaml");
    expect(comment).toContain(`- ${HOME} (evil is not a package of this workspace)`);
    expect(h.gateCalls).toBe(0);
  });

  it("gives a failed resolution to the agent as a fix round", async () => {
    h.stubFlutter('case "$*" in *--offline*) echo "version solving failed"; exit 1;; esac');
    h.agent.next(change(HOME, homeWith("  ui: 0.0.1")), () => {
      h.stubFlutter("exit 0");
      return finished();
    });
    await h.poll();
    expect(h.agent.calls[1]?.prompt).toContain("flutter pub get --offline");
    expect(h.agent.calls[1]?.prompt).toContain("version solving failed");
    expect(await state()).toBe("PR_OPEN");
    expect((await h.tickets.get("T-1"))?.fixRoundsUsed).toBe(1);
    expect(h.gateCalls).toBe(1);
  });

  it("neither fails on nor commits a lock file changed only by preparation", async () => {
    h.stubFlutter('echo "lock v2" > pubspec.lock');
    h.agent.next(change());
    await h.poll();
    expect(await state()).toBe("PR_OPEN");
    expect(lastCommitFiles(h, "ai/T-1")).toEqual(["lib/a.dart"]);
    expect(git(h.origin, "show", "ai/T-1:pubspec.lock")).toBe("lock v1\n");
  });

  it("fails when the pull request cannot be created, with the error on the ticket", async () => {
    h.ado.failCreate = "Azure DevOps POST /pullrequests failed with 403: no permission";
    h.agent.next(change());
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(h.jira.lastComment("T-1")).toContain("403: no permission");
    // The work itself was pushed and is named.
    expect(remoteHas(h, "ai/T-1")).toBe(true);
  });

  it("fails when the agent reports finished without changing anything", async () => {
    h.agent.next(() => finished());
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(h.jira.lastComment("T-1")).toContain("changed nothing");
  });
});

describe("check gate with fix rounds", () => {
  it("delivers when the checks are clean", async () => {
    h.agent.next(change());
    await h.poll();
    expect(h.gateCalls).toBe(1);
    expect(h.agent.calls).toHaveLength(1);
    expect(await state()).toBe("PR_OPEN");
  });

  it("gives failing output to the same session and re-runs all checks, delivering once fixed on round two", async () => {
    h.gateResults.push([{ command: "dart analyze", output: "error A" }], [{ command: "bloc lint apps packages", output: "error B" }]);
    h.agent.next(change(), change("lib/a.dart", "// fix 1\n"), change("lib/a.dart", "// fix 2\n", "Fixed properly."));
    await h.poll();
    expect(await state()).toBe("PR_OPEN");
    expect(h.gateCalls).toBe(3);
    expect(h.agent.calls.map((call) => call.resumeSessionId)).toEqual([undefined, "session-1", "session-1"]);
    expect(h.agent.calls[1]?.prompt).toContain("$ dart analyze\nerror A");
    expect(h.agent.calls[2]?.prompt).toContain("$ bloc lint apps packages\nerror B");
    expect((await h.tickets.get("T-1"))?.fixRoundsUsed).toBe(2);
    expect(h.ado.pullRequests[0]?.description).toContain("Fixed properly.");
    expect(git(h.origin, "show", "ai/T-1:lib/a.dart")).toBe("// fix 2\n");
  });

  it("fails with the output when checks still fail after the allowed rounds, keeping the work on the branch", async () => {
    const failing = [{ command: "dart analyze", output: "error - still broken" }];
    h.gateResults.push(failing, failing, failing, failing);
    h.agent.next(change(), change("lib/a.dart", "// 1\n"), change("lib/a.dart", "// 2\n"), change("lib/a.dart", "// 3\n"));
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(h.agent.calls).toHaveLength(4); // the first run and three fix rounds
    expect(h.gateCalls).toBe(4);
    expect(h.ado.pullRequests).toHaveLength(0);
    const comment = h.jira.lastComment("T-1");
    expect(comment).toContain("still fail after 3 fix rounds");
    expect(comment).toContain("error - still broken");
    expect(comment).toContain("Unfinished work was pushed to the branch ai/T-1");
    expect(remoteHas(h, "ai/T-1")).toBe(true);
  });
});

describe("run outcomes and uniform failure", () => {
  it("fails without a branch when there is nothing to preserve", async () => {
    h.agent.next(() => ({ kind: "not_doable", summary: "It needs a new dependency." }));
    await h.poll();
    expect(await h.tickets.get("T-1")).toMatchObject({ state: "FAILED", worktreePath: null });
    expect(h.jira.labels("T-1")).toEqual(["ai-failed", "aiagent"]);
    const comment = h.jira.lastComment("T-1");
    expect(comment).toContain("cannot be done by it: It needs a new dependency.");
    expect(comment).toContain("There were no changes to preserve.");
    expect(comment).toContain("remove the label ai-failed");
    expect(remoteHas(h, "ai/T-1")).toBe(false);
    expect(existsSync(worktree())).toBe(false);
    expect(h.ado.pullRequests).toHaveLength(0);
  });

  it("preserves partial work on the branch and names it", async () => {
    h.agent.next((ctx) => {
      ctx.write("lib/half.dart", "// half done\n");
      return { kind: "error", message: "The agent run ended without a valid structured result", sessionMissing: false };
    });
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(lastCommitFiles(h, "ai/T-1")).toEqual(["lib/half.dart"]);
    expect(git(h.origin, "log", "-1", "--format=%s", "ai/T-1").trim()).toBe("T-1: unfinished work by the AI agent");
    expect(h.jira.lastComment("T-1")).toContain("without a valid structured result");
    expect(h.jira.lastComment("T-1")).toContain("pushed to the branch ai/T-1");
    expect(h.ado.pullRequests).toHaveLength(0);
  });

  it("does not preserve partial work that touches a protected path", async () => {
    h.agent.next((ctx) => {
      ctx.write("lib/half.dart", "// half done\n");
      ctx.write(".azuredevops/pipeline.yml", "trigger: none\n");
      return { kind: "stopped", reason: "timeout" };
    });
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(remoteHas(h, "ai/T-1")).toBe(false);
    expect(h.jira.lastComment("T-1")).toContain("The work was not preserved, because it changes protected files:\n- .azuredevops/pipeline.yml");
  });

  it("states the limit that stopped the run", async () => {
    h.jira.add("T-2");
    h.jira.add("T-3");
    h.agent.next(
      () => ({ end: { kind: "stopped", reason: "timeout" }, costUsd: 1.5 }),
      () => ({ end: { kind: "stopped", reason: "ticket_budget" }, costUsd: 10.02 }),
      () => ({ end: { kind: "stopped", reason: "monthly_budget" }, costUsd: 3 }),
    );
    await h.poll();
    await h.poll();
    await h.poll();
    expect(h.jira.lastComment("T-1")).toContain("exceeded the time limit of 60 minutes. ($1.50 spent on this ticket.)");
    expect(h.jira.lastComment("T-2")).toContain("cost cap of $10.00 was reached ($10.02 spent)");
    expect(h.jira.lastComment("T-3")).toContain("monthly budget of $200.00 for all tickets was reached");
    expect([await state("T-1"), await state("T-2"), await state("T-3")]).toEqual(["FAILED", "FAILED", "FAILED"]);
    // Stopped runs are counted in the ticket's and the month's totals.
    expect((await h.tickets.get("T-2"))?.costUsd).toBe(10.02);
    expect(await h.tickets.monthlySpend("UTC")).toBeCloseTo(14.52);
  });

  it("fails when workspace preparation fails, with the tool's output", async () => {
    h.stubFlutter('echo "version solving failed" >&2; exit 66');
    await h.poll();
    expect(await state()).toBe("FAILED");
    expect(h.agent.calls).toHaveLength(0);
    expect(h.jira.lastComment("T-1")).toContain("version solving failed");
  });

  it("still fails the ticket in the database when Jira cannot be written, and repairs the label on a later poll", async () => {
    h.agent.next(() => {
      h.jira.failWrites = true;
      return { kind: "not_doable", summary: "No." };
    });
    await h.poll();
    expect(await h.tickets.get("T-1")).toMatchObject({ state: "FAILED", labelSynced: false });
    expect(h.jira.labels("T-1")).toEqual(["ai-working", "aiagent"]);
    h.jira.failWrites = false;
    // Without its label the ticket looks eligible, but it must not be retried.
    h.jira.setLabels("T-1", ["aiagent"]);
    await h.poll();
    expect(h.jira.labels("T-1")).toEqual(["ai-failed", "aiagent"]);
    expect(await state()).toBe("FAILED");
    expect(h.agent.calls).toHaveLength(1);
  });
});

describe("question flow", () => {
  const ask = async () => {
    h.agent.next((ctx) => {
      ctx.write("lib/wip.dart", "// work in progress\n");
      return asks("Which currency should the fee use?");
    });
    await h.poll();
  };

  it("posts the question, waits with ai-waiting, keeps the worktree, and frees the slot", async () => {
    await ask();
    expect(await state()).toBe("WAITING");
    expect(h.jira.labels("T-1")).toEqual(["ai-waiting", "aiagent"]);
    const question = h.jira.lastComment("T-1");
    expect(question).toMatch(/^_Automated comment/);
    expect(question).toContain("Which currency should the fee use?");
    expect(existsSync(join(worktree(), "lib", "wip.dart"))).toBe(true);
    const ticket = await h.tickets.get("T-1");
    expect(ticket?.questionCommentId).toBe(h.jira.comments("T-1").at(-1)?.id);

    // Concurrency is 1: a waiting ticket does not hold the slot.
    h.jira.add("T-2");
    h.agent.next(change("lib/b.dart"));
    await h.poll();
    expect(await state("T-2")).toBe("PR_OPEN");
    expect(await state()).toBe("WAITING");
  });

  it("resumes the same session in the same worktree on the assignee's reply, passing every new comment", async () => {
    await ask();
    h.jira.humanComment("T-1", "acc-po", "Probably the account currency?");
    h.jira.humanComment("T-1", "acc-dev", "Use the instrument currency.");
    h.agent.next((ctx) => {
      expect(existsSync(join(ctx.request.worktree, "lib", "wip.dart"))).toBe(true);
      ctx.write("lib/a.dart", "// done\n");
      return finished();
    });
    await h.poll();
    expect(await state()).toBe("PR_OPEN");
    const resumed = h.agent.calls[1];
    expect(resumed?.resumeSessionId).toBe("session-1");
    expect(resumed?.prompt).toContain("User acc-po:\nProbably the account currency?");
    expect(resumed?.prompt).toContain("User acc-dev:\nUse the instrument currency.");
    expect(resumed?.prompt).not.toContain("Which currency should the fee use?");
    expect(lastCommitFiles(h, "ai/T-1")).toEqual(["lib/a.dart", "lib/wip.dart"]);
  });

  it("stays waiting on a comment from someone who is not the assignee", async () => {
    await ask();
    h.jira.humanComment("T-1", "acc-po", "I think EUR.");
    await h.poll();
    expect(await state()).toBe("WAITING");
    expect(h.agent.calls).toHaveLength(1);
  });

  it("stays waiting when the only newer comments are the service's own, though they share the assignee's account", async () => {
    await ask();
    // The question itself was posted by acc-dev, the assignee's account.
    expect(h.jira.comments("T-1").at(-1)?.authorAccountId).toBe("acc-dev");
    await h.poll();
    await h.poll();
    expect(await state()).toBe("WAITING");
    expect(h.agent.calls).toHaveLength(1);
    expect(h.jira.comments("T-1")).toHaveLength(1); // no reminder was posted
  });

  it("follows a reassignment: the new assignee's reply resumes, the old one's does not", async () => {
    await ask();
    h.jira.reassign("T-1", "acc-new");
    h.jira.humanComment("T-1", "acc-dev", "Old assignee here: EUR.");
    await h.poll();
    expect(await state()).toBe("WAITING");
    h.jira.humanComment("T-1", "acc-new", "New assignee: use USD.");
    h.agent.next(change());
    await h.poll();
    expect(await state()).toBe("PR_OPEN");
  });

  it("keeps an answered ticket waiting while no slot is free, then resumes it", async () => {
    await ask();
    h.jira.add("T-2");
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    h.agent.next(async (ctx) => {
      await held;
      ctx.write("lib/b.dart", "// b\n");
      return finished();
    });
    await h.poller.tick(); // T-2 takes the only slot and keeps running
    h.jira.humanComment("T-1", "acc-dev", "USD.");
    await h.poller.tick();
    expect(await state()).toBe("WAITING");
    expect(h.jira.labels("T-1")).toEqual(["ai-waiting", "aiagent"]);
    release();
    await h.pipeline.idle();
    h.agent.next(change());
    await h.poll();
    expect(await state()).toBe("PR_OPEN");
  });

  it("can ask again when the reply does not answer the question", async () => {
    await ask();
    h.jira.humanComment("T-1", "acc-dev", "Not sure what you mean.");
    h.agent.next(() => asks("The fee can be shown in EUR or USD. Which one?"));
    await h.poll();
    expect(await state()).toBe("WAITING");
    expect(h.jira.lastComment("T-1")).toContain("EUR or USD");
    // The earlier reply is older than the new question and does not resume it again.
    await h.poll();
    expect(h.agent.calls).toHaveLength(2);
  });

  it("carries the ticket's cost across the question", async () => {
    await ask();
    h.jira.humanComment("T-1", "acc-dev", "USD.");
    h.agent.next(change());
    await h.poll();
    expect((await h.tickets.get("T-1"))?.costUsd).toBe(0.5);
    // The resumed run could spend only the remainder of the cap.
    expect(h.agent.calls[1]).toMatchObject({ budgetUsd: 9.75, budgetKind: "ticket" });
  });
});

describe("polling order and the monthly budget", () => {
  it("resumes an answered ticket before claiming a new one when one slot is free", async () => {
    h.agent.next(() => asks("Which one?"));
    await h.poll();
    h.jira.add("T-0"); // sorts first in the search results
    h.jira.add("T-2");
    h.jira.humanComment("T-1", "acc-dev", "The second.");
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    h.agent.next(async (ctx) => {
      await held;
      ctx.write("lib/a.dart", "// done\n");
      return finished();
    });
    await h.poller.tick();
    expect(await state("T-1")).toBe("WORKING");
    expect(await h.tickets.get("T-0")).toBeNull();
    expect(await h.tickets.get("T-2")).toBeNull();
    expect(h.jira.labels("T-0")).toEqual(["aiagent"]);
    release();
    await h.pipeline.idle();
  });

  it("with the monthly budget exhausted, still reconciles but neither resumes nor claims, leaving Jira untouched", async () => {
    // T-1 waits with an answer; T-2 is working in the database but lost its label; T-3 is new.
    h.agent.next(() => asks("Which one?"));
    await h.poll();
    h.jira.humanComment("T-1", "acc-dev", "The second.");
    h.jira.add("T-3");
    const spent = await h.runs.create("T-1");
    await h.runs.finish(spent.id, "finished", 200, []);
    h.jira.removeLabel("T-1", "ai-waiting");
    const before = h.jira.writes.length;

    await h.poll();
    // Reconcile ran: the hand-removed label is back.
    expect(h.jira.labels("T-1")).toEqual(["ai-waiting", "aiagent"]);
    expect(h.jira.writes.slice(before)).toEqual(["labels T-1 +ai-waiting -"]);
    // Resume and claim did not run.
    expect(await state("T-1")).toBe("WAITING");
    expect(await h.tickets.get("T-3")).toBeNull();
    expect(h.jira.labels("T-3")).toEqual(["aiagent"]);
    expect(h.jira.comments("T-3")).toHaveLength(0);
    expect(h.agent.calls).toHaveLength(1);

    // Cancellation still works while the budget is exhausted.
    h.jira.removeLabel("T-1", "aiagent");
    await h.poll();
    expect(await state("T-1")).toBe("CANCELLED");
  });

  it("leaves an unassigned ticket alone", async () => {
    h.jira.add("T-9", { assigneeAccountId: null, assigneeName: null });
    h.agent.next(change());
    await h.poll();
    expect(await h.tickets.get("T-9")).toBeNull();
    expect(h.jira.labels("T-9")).toEqual(["aiagent"]);
    expect(h.jira.comments("T-9")).toHaveLength(0);
  });

  it("works on as many tickets at once as the concurrency allows, in isolated worktrees", async () => {
    await h.cleanup();
    h = await createHarness({ CONCURRENCY: "2" });
    for (const key of ["T-1", "T-2", "T-3"]) h.jira.add(key);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const work = async (ctx: Parameters<Parameters<Harness["agent"]["next"]>[0]>[0]) => {
      await held;
      ctx.write(`lib/${ctx.request.worktree.split("/").at(-1)}.dart`, "// x\n");
      return finished();
    };
    h.agent.next(work, work, work);
    await h.poller.tick();
    expect((await h.tickets.listByState("WORKING")).map((t) => t.key)).toEqual(["T-1", "T-2"]);
    expect(h.jira.labels("T-3")).toEqual(["aiagent"]);
    release();
    await h.pipeline.idle();
    expect(lastCommitFiles(h, "ai/T-1")).toEqual(["lib/T-1.dart"]);
    expect(lastCommitFiles(h, "ai/T-2")).toEqual(["lib/T-2.dart"]);
    await h.poll();
    expect(await state("T-3")).toBe("PR_OPEN");
    expect(h.logs.filter((entry) => entry.level === "error")).toEqual([]);
  });
});

describe("cancellation, retry, re-queue, and label repair", () => {
  it("cancels a running ticket when the trigger label is removed", async () => {
    h.agent.next(async (ctx) => {
      ctx.write("lib/half.dart", "// half\n");
      await ctx.untilStopped();
      return { end: { kind: "stopped", reason: "cancelled" }, costUsd: 0.4 };
    });
    await pollUntilAgentRuns();
    expect(await state()).toBe("WORKING");
    h.jira.removeLabel("T-1", "aiagent");
    await h.poll();

    expect(await state()).toBe("CANCELLED");
    expect(h.jira.labels("T-1")).toEqual([]);
    expect(h.ado.pullRequests).toHaveLength(0);
    expect(existsSync(worktree())).toBe(false);
    // Partial work is kept on the branch and the comment names it.
    expect(lastCommitFiles(h, "ai/T-1")).toEqual(["lib/half.dart"]);
    expect(h.jira.lastComment("T-1")).toContain("cancelled because the label aiagent was removed");
    expect(h.jira.lastComment("T-1")).toContain("pushed to the branch ai/T-1");
    // The stopped run's cost is counted.
    expect((await h.runs.listForTicket("T-1"))[0]).toMatchObject({ outcome: "stopped", costUsd: 0.4 });
    expect(await h.tickets.monthlySpend("UTC")).toBe(0.4);
    // It is not picked up again while the trigger label is absent.
    await h.poll();
    expect(h.agent.calls).toHaveLength(1);
  });

  it("cancels a waiting ticket, and later replies do not resume it", async () => {
    h.agent.next(() => asks("Which one?"));
    await h.poll();
    h.jira.removeLabel("T-1", "aiagent");
    await h.poll();
    expect(await state()).toBe("CANCELLED");
    expect(h.jira.labels("T-1")).toEqual([]);
    expect(existsSync(worktree())).toBe(false);
    h.jira.humanComment("T-1", "acc-dev", "The second.");
    await h.poll();
    expect(await state()).toBe("CANCELLED");
    expect(h.agent.calls).toHaveLength(1);
  });

  it("retries a failed ticket with a new session and a fresh budget when ai-failed is removed", async () => {
    h.agent.next((ctx) => {
      ctx.write("lib/half.dart", "// half\n");
      return { end: { kind: "stopped", reason: "ticket_budget" }, costUsd: 10 };
    });
    await h.poll();
    expect(await state()).toBe("FAILED");
    await h.poll(); // still labelled ai-failed: nothing happens
    expect(h.agent.calls).toHaveLength(1);

    h.jira.removeLabel("T-1", "ai-failed");
    h.agent.next((ctx) => {
      // The retry continues from the branch the failed attempt pushed.
      expect(existsSync(join(ctx.request.worktree, "lib", "half.dart"))).toBe(true);
      ctx.write("lib/a.dart", "// done\n");
      return finished();
    });
    await h.poll();
    expect(await state()).toBe("PR_OPEN");
    const retry = h.agent.calls[1];
    expect(retry?.resumeSessionId).toBeUndefined();
    expect(retry?.budgetUsd).toBe(10);
    expect(retry?.prompt).toContain("Jira ticket T-1");
    expect(retry?.prompt).toContain("already holds earlier, unfinished work");
    expect((await h.tickets.get("T-1"))?.costUsd).toBe(0.25);
    // The month still includes the failed attempt.
    expect(await h.tickets.monthlySpend("UTC")).toBe(10.25);
  });

  it("re-queues a ticket when ai-pr-open is removed: same branch and pull request, same session, new comments, fresh budget", async () => {
    h.agent.next(change("lib/a.dart", "// v1\n"));
    await h.poll();
    expect(h.ado.pullRequests).toHaveLength(1);
    // Someone else pushes to the pull request branch, as the merge pipeline does.
    const other = join(h.origin, "..", "other");
    git(join(h.origin, ".."), "clone", "--quiet", "--branch", "ai/T-1", h.origin, other);
    git(other, "commit", "--quiet", "--allow-empty", "-m", "Merge main into ai/T-1");
    git(other, "push", "--quiet", "origin", "ai/T-1");

    h.jira.humanComment("T-1", "acc-reviewer", "Please rename the helper to formatFee.");
    h.jira.removeLabel("T-1", "ai-pr-open");
    h.agent.next((ctx) => {
      ctx.write("lib/a.dart", "// v2\n");
      return finished("Renamed the helper.");
    });
    await h.poll();

    expect(await state()).toBe("PR_OPEN");
    expect(h.jira.labels("T-1")).toEqual(["ai-pr-open", "aiagent"]);
    expect(h.ado.pullRequests).toHaveLength(1);
    const requeued = h.agent.calls[1];
    expect(requeued?.resumeSessionId).toBe("session-1");
    expect(requeued?.prompt).toContain("Please rename the helper to formatFee.");
    expect(requeued?.prompt).not.toContain("Pull request opened");
    expect(requeued?.budgetUsd).toBe(10);
    expect(git(h.origin, "log", "--format=%s", "ai/T-1").trim().split("\n")).toEqual(["T-1: Summary of T-1", "Merge main into ai/T-1", "T-1: Summary of T-1", "initial"]);
    expect(git(h.origin, "show", "ai/T-1:lib/a.dart")).toBe("// v2\n");
    expect(h.jira.lastComment("T-1")).toContain("Pull request updated with new changes: https://ado.example.com/pr/1");
    expect((await h.tickets.get("T-1"))?.costUsd).toBe(0.25);
  });

  it("opens a new pull request on re-queue when the earlier one was completed or abandoned", async () => {
    h.agent.next(change("lib/a.dart", "// v1\n"));
    await h.poll();
    (h.ado.pullRequests[0] as { status: string }).status = "abandoned";
    h.jira.removeLabel("T-1", "ai-pr-open");
    h.agent.next(change("lib/a.dart", "// v2\n"));
    await h.poll();
    expect(h.ado.pullRequests.map((pr) => pr.status)).toEqual(["abandoned", "active"]);
    expect(h.jira.lastComment("T-1")).toContain("Pull request opened: https://ado.example.com/pr/2");
  });

  it("lets the agent ask what to change when ai-pr-open is removed without a comment", async () => {
    h.agent.next(change());
    await h.poll();
    h.jira.removeLabel("T-1", "ai-pr-open");
    h.agent.next(() => asks("What should change?"));
    await h.poll();
    expect(h.agent.calls[1]?.prompt).toContain("No comments were added since the pull request was opened");
    expect(await state()).toBe("WAITING");
    expect(h.jira.labels("T-1")).toEqual(["ai-waiting", "aiagent"]);
  });

  it("does nothing when the trigger label is removed from a ticket with a pull request", async () => {
    h.agent.next(change());
    await h.poll();
    h.jira.removeLabel("T-1", "aiagent");
    const writes = h.jira.writes.length;
    await h.poll();
    expect(await state()).toBe("PR_OPEN");
    expect(h.jira.writes).toHaveLength(writes);
    expect(h.ado.pullRequests[0]?.status).toBe("active");
  });

  it("puts back ai-working removed by hand without disturbing the run", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    h.agent.next(async (ctx) => {
      await held;
      ctx.write("lib/a.dart", "// done\n");
      return finished();
    });
    await pollUntilAgentRuns();
    h.jira.removeLabel("T-1", "ai-working");
    await h.poller.tick();
    expect(h.jira.labels("T-1")).toEqual(["ai-working", "aiagent"]);
    expect(h.agent.calls).toHaveLength(1);
    release();
    await h.pipeline.idle();
    expect(await state()).toBe("PR_OPEN");
  });

  it("puts back ai-waiting removed by hand and does not claim the ticket as new work", async () => {
    h.agent.next(() => asks("Which one?"));
    await h.poll();
    h.jira.removeLabel("T-1", "ai-waiting");
    await h.poll();
    expect(h.jira.labels("T-1")).toEqual(["ai-waiting", "aiagent"]);
    expect(await state()).toBe("WAITING");
    expect(h.agent.calls).toHaveLength(1);
  });
});

describe("restart and shutdown", () => {
  it("recovers a ticket whose run was killed mid-way, in the same session and worktree", async () => {
    h.agent.next(async (ctx) => {
      ctx.write("lib/half.dart", "// half\n");
      // The process dies here: for the rest of the test this run never returns (cleanup releases it).
      await ctx.untilStopped();
      return { kind: "stopped", reason: "cancelled" };
    });
    await pollUntilAgentRuns();
    expect(await state()).toBe("WORKING");
    expect((await h.runs.listUnfinished()).length).toBe(1);
    // A label that disagrees with the database is corrected too.
    h.jira.setLabels("T-1", ["aiagent", "ai-waiting"]);

    const second = h.restart();
    second.agent.next((ctx) => {
      expect(existsSync(join(ctx.request.worktree, "lib", "half.dart"))).toBe(true);
      ctx.write("lib/a.dart", "// done\n");
      return finished();
    });
    await second.poller.recover();
    await second.pipeline.idle();
    await second.poller.tick();

    expect(await state()).toBe("PR_OPEN");
    expect(second.agent.calls[0]?.resumeSessionId).toBe("session-1");
    expect(second.agent.calls[0]?.prompt).toContain("service was restarted");
    expect(await h.runs.listUnfinished()).toEqual([]);
    expect((await h.runs.listForTicket("T-1")).map((run) => run.outcome)).toEqual(["stopped", "finished"]);
    expect(h.jira.labels("T-1")).toEqual(["ai-pr-open", "aiagent"]);
    expect(lastCommitFiles(h, "ai/T-1")).toEqual(["lib/a.dart", "lib/half.dart"]);
  });

  it("re-applies a label that disagrees with the database after a restart", async () => {
    h.agent.next(() => asks("Which one?"));
    await h.poll();
    h.jira.setLabels("T-1", ["aiagent", "ai-working", "ai-failed"]);
    const second = h.restart();
    await second.poller.recover();
    await second.poller.tick();
    expect(h.jira.labels("T-1")).toEqual(["ai-waiting", "aiagent"]);
    expect(await state()).toBe("WAITING");
  });

  it("stops a running ticket on shutdown without failing it, and continues it on the next start", async () => {
    h.agent.next(async (ctx) => {
      ctx.write("lib/half.dart", "// half\n");
      await ctx.untilStopped();
      return { end: { kind: "stopped", reason: "cancelled" }, costUsd: 0.3 };
    });
    await pollUntilAgentRuns();
    await h.poller.stop();
    await h.pipeline.shutdown();

    // Consistent: still claimed, labelled as working, worktree and cost intact, nothing pushed, no failure comment.
    expect(await h.tickets.get("T-1")).toMatchObject({ state: "WORKING", costUsd: 0.3, sessionId: "session-1" });
    expect(h.jira.labels("T-1")).toEqual(["ai-working", "aiagent"]);
    expect(h.jira.comments("T-1")).toHaveLength(0);
    expect(existsSync(join(worktree(), "lib", "half.dart"))).toBe(true);
    expect(remoteHas(h, "ai/T-1")).toBe(false);
    expect(await h.runs.listUnfinished()).toEqual([]);

    const second = h.restart();
    second.agent.next(change());
    await second.poller.recover();
    await second.pipeline.idle();
    expect(await state()).toBe("PR_OPEN");
  });
});
