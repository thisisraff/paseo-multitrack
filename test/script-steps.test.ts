import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { trackSource, type PromptedTrack } from "../shared/tracks.ts";
import { parseTrack } from "../shared/track-schema.ts";
import { Store } from "../server/store.ts";
import { Workflow } from "../server/workflow.ts";
import type { Commands } from "../shared/qa.ts";
import { reportTail } from "../server/command-runs.ts";
import { scriptReport } from "../shared/script-report.ts";
import { fakeGateway, fakeGh, fakeRunner } from "./fakes.ts";
import { humanStep } from "../shared/human-step.ts";

// Script steps (FEAT-390): a step whose own work is a command in the tracker's command runner,
// and whose exit code is its outcome. On the Workflow seam with an in-memory Store, a fake Paseo and
// a fake runner whose runs the tests finish.

/** Build → Tests (`npm test`, issues back to Build) → Review → Tests & QA → Done, with `tests` overriding Tests' keys. */
function ciTrack(tests: Record<string, unknown> = {}, extra: Record<string, unknown>[] = []): PromptedTrack {
  return parseTrack({
    id: "ci",
    name: "CI",
    steps: [
      { id: "build", name: "Build", prompt: "Build it", exit: "auto" },
      { id: "tests", name: "Tests", script: "npm test", routes: { issues: "build" }, ...tests },
      { id: "review", name: "Review", prompt: "Tests said: {outcome.tests}\nPrevious: {prev.outcome}", exit: "auto" },
      { id: "qa", name: "Tests & QA" },
      ...extra,
    ],
  });
}

function setup(track: PromptedTrack = ciTrack(), options: { commands?: Commands } = {}) {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 10, 11, 0, 0, tick++)).toISOString();
  const tracks = trackSource([track]);
  const db = new DatabaseSync(":memory:");
  const store = new Store(db, tracks, now);
  const runner = fakeRunner();
  const commands = options.commands ?? {};
  const workflow = new Workflow(store, tracks, () => [], { runner: runner.runner, now: () => Date.UTC(2026, 10, 11, 12), gh: fakeGh().exec, project: async () => ({ state: "ok", commands, prompts: {} }) });
  const fake = fakeGateway();
  const task = store.createTask({ title: "Playlist import", description: "Import playlists", trackId: track.id, projectPath: "/repo", projectName: "repo" });
  return { ...fake, store, workflow, runner, task, db };
}

type Ctx = ReturnType<typeof setup>;

const completed = { kind: "completed" } as const;
const withAutomation = { stopRunning: true, runAutomation: true } as const;
const summaries = (ctx: Ctx) => ctx.store.events(ctx.task.id).map((e) => e.summary);
const task = (ctx: Ctx) => ctx.store.getTask(ctx.task.id);
const outcomeCount = (ctx: Ctx) => (ctx.db.prepare("select count(*) as n from outcomes where task_id = ? and column_id = 'tests'").get(ctx.task.id) as { n: number }).n;

async function report(ctx: Ctx, agentId: string, kind: "done" | "issues", message: string, turn: string) {
  ctx.workflow.reportOutcome(agentId, { kind, message });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, turn, completed, null);
}

/** Builds the task: Build's agent reports done, so the task enters Tests and its command starts. */
async function built(ctx: Ctx): Promise<string> {
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  const build = ctx.created[0]!.agentId;
  await report(ctx, build, "done", "Built it", "b1");
  return build;
}

/** Finishes the newest run with `code` and lets the tracker see it. */
async function finish(ctx: Ctx, code: number, output = "") {
  ctx.runner.finish(ctx.runner.last(), code, output);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
}

test("Build's done enters Tests, which runs npm test in the task's worktree with the MULTITRACK_* variables, and no session", async () => {
  const ctx = setup();
  await built(ctx);
  assert.equal(task(ctx).stepId, "tests");
  assert.equal(ctx.runner.starts.length, 1);
  const start = ctx.runner.starts[0]!;
  assert.deepEqual([start.command, start.cwd], ["npm test", "/worktrees/task"]);
  assert.equal(start.env.MULTITRACK_TASK_ID, ctx.task.id);
  assert.equal(start.env.MULTITRACK_WORKTREE, "/worktrees/task");
  assert.equal(ctx.created.length, 1, "no agent starts for a script step");
  assert.deepEqual([task(ctx).ball.state, task(ctx).ball.reason], ["working", "Tests running: npm test"]);
});

test("a failing Tests sends the task back to Build's session with the verdict and the output's last lines", async () => {
  const ctx = setup();
  const build = await built(ctx);
  await finish(ctx, 1, "ok 1 parses\nnot ok 2 imports\n");
  assert.equal(task(ctx).stepId, "build");
  assert.ok(summaries(ctx).includes("Sent back from Tests: `npm test` failed (exit 1)"), summaries(ctx).join("\n"));
  const rework = ctx.sent.at(-1)!;
  assert.equal(rework.agentId, build);
  assert.match(rework.text, /## Sent back from Tests/);
  assert.match(rework.text, /`npm test` failed \(exit 1\)\n\n```\nok 1 parses\nnot ok 2 imports\n```/);
});

test("a passing Tests moves on to Review, whose {outcome.tests} and {prev.outcome} read the verdict, as get_task's latest report does", async () => {
  const ctx = setup();
  await built(ctx);
  await finish(ctx, 0, "all 12 passed\n");
  assert.equal(task(ctx).stepId, "review");
  const review = ctx.created.at(-1)!;
  assert.equal(review.stepId, "review");
  assert.match(review.prompt, /Tests said: `npm test` passed\n\n```\nall 12 passed\n```\nPrevious: `npm test` passed/);
  assert.deepEqual(ctx.store.latestOutcome(ctx.task.id), { stepId: "tests", kind: "done", message: "`npm test` passed\n\n```\nall 12 passed\n```" });
});

test("a result whose routing throws stays unrouted, and the next reconcile routes it", async () => {
  const ctx = setup();
  await built(ctx);
  const moveTask = ctx.store.moveTask.bind(ctx.store);
  ctx.store.moveTask = () => {
    throw new Error("database is locked");
  };
  await finish(ctx, 0, "all 12 passed\n");
  assert.deepEqual([task(ctx).stepId, outcomeCount(ctx)], ["tests", 0]);
  assert.ok(summaries(ctx).includes("Couldn't route Tests's result: database is locked"), summaries(ctx).join("\n"));
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.equal(summaries(ctx).filter((s) => s.startsWith("Couldn't route")).length, 1, "a retry that fails the same way isn't noted again");

  ctx.store.moveTask = moveTask;
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.deepEqual([task(ctx).stepId, outcomeCount(ctx)], ["review", 1]);
});

test("a failing Tests with no issues route waits in Tests under Needs you with the output's tail, and is routed only once", async () => {
  const ctx = setup(ciTrack({ routes: {} }));
  await built(ctx);
  await finish(ctx, 2, "boom\n");
  assert.equal(task(ctx).stepId, "tests");
  assert.deepEqual([task(ctx).ball.state, task(ctx).ball.reason, task(ctx).ball.message], ["needs_me", "Tests failed (exit 2)", "`npm test` failed (exit 2)\n\n```\nboom\n```"]);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.equal(ctx.store.latestOutcome(ctx.task.id)?.kind, "issues");
  assert.equal(outcomeCount(ctx), 1);
});

test("a result collected while Paseo was unreachable is routed once a gateway comes", async () => {
  const ctx = setup();
  await built(ctx);
  ctx.runner.finish(ctx.runner.last(), 0, "fine\n");
  await ctx.workflow.reconcileDeploys(null);
  assert.equal(task(ctx).stepId, "tests");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.equal(task(ctx).stepId, "review");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.equal(ctx.created.filter((c) => c.stepId === "review").length, 1);
});

test("Tests' hooks run first and the command waits for them; a failed hook stops before the command", async () => {
  const ctx = setup(ciTrack({ before: [{ script: "npm run lint", name: "Lint" }] }));
  await built(ctx);
  assert.deepEqual(ctx.runner.starts.map((s) => s.command), ["npm run lint"]);
  await finish(ctx, 0);
  assert.deepEqual(ctx.runner.starts.map((s) => s.command), ["npm run lint", "npm test"]);

  const failing = setup(ciTrack({ before: [{ script: "npm run lint", name: "Lint" }] }));
  await built(failing);
  await finish(failing, 1);
  assert.deepEqual(failing.runner.starts.map((s) => s.command), ["npm run lint"]);
  assert.equal(task(failing).wrapup?.state, "failed");
});

test("a failure routed into a human step shows in its ball; a route to Tests itself runs the command again", async () => {
  const human = setup(ciTrack({ routes: { issues: "qa" } }));
  await built(human);
  await finish(human, 1, "red\n");
  assert.deepEqual([task(human).stepId, task(human).ball.reason, task(human).ball.message], ["qa", "Tests failed (exit 1)", "`npm test` failed (exit 1)\n\n```\nred\n```"]);

  const again = setup(ciTrack({ routes: { issues: "tests" } }));
  await built(again);
  await finish(again, 1, "flaky\n");
  assert.equal(task(again).stepId, "tests");
  assert.deepEqual(again.runner.starts.map((s) => s.command), ["npm test", "npm test"]);
  assert.equal(task(again).ball.reason, "Tests running: npm test");
});

test("a track without script steps runs as before", async () => {
  const ctx = setup(parseTrack({ id: "ci", name: "CI", steps: [{ id: "build", name: "Build", prompt: "Build it", exit: "auto" }, { id: "review", name: "Review", prompt: "Review", exit: "auto" }] }));
  await built(ctx);
  assert.equal(task(ctx).stepId, "review");
  assert.equal(ctx.runner.starts.length, 0);
});

test("a script's report is its verdict and the output's last 200 lines or 16 KB, cut at a line boundary and fenced past any backticks", () => {
  const many = Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join("\n");
  const tail = reportTail(many)!;
  assert.equal(tail.split("\n").length, 200);
  assert.equal(tail.split("\n")[0], "line 51");
  const wide = Array.from({ length: 100 }, (_, i) => `${i}`.padEnd(1000, "x")).join("\n");
  const cut = reportTail(wide)!;
  assert.ok(Buffer.byteLength(cut) <= 16 * 1024);
  assert.ok(cut.startsWith("84x"), cut.slice(0, 10));
  const euros = reportTail("€".repeat(6000))!;
  assert.ok(!euros.includes("\uFFFD") && euros.startsWith("€"), euros.slice(0, 3));
  assert.equal(scriptReport("npm test", 0, null), "`npm test` passed");
  assert.equal(scriptReport("npm test", 3, "see ```code``` and ````"), "`npm test` failed (exit 3)\n\n`````\nsee ```code``` and ````\n`````");
});

test("an agent step routing into Tests is told so in its footer", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.match(ctx.created[0]!.prompt, /done → Tests/);
});

// Slice 2: failed runs, Run and Retry by hand, leaving, the loop cap.

test("a failed run (timed out, couldn't start, interrupted, stopped) waits in Tests under Needs you, records no outcome and routes nothing", async () => {
  const cases: [string, (ctx: Ctx) => Promise<void>, string][] = [
    ["timeout", async (ctx) => {
      const late = new Workflow(ctx.store, trackSource([ciTrack()]), () => [], { runner: ctx.runner.runner, now: () => Date.UTC(2026, 10, 11, 13) });
      await late.reconcileDeploys(ctx.gateway);
    }, "Tests failed: timed out after 15 min"],
    ["gone", async (ctx) => {
      ctx.runner.gone(ctx.runner.last(), "half");
      await ctx.workflow.reconcileDeploys(ctx.gateway);
    }, "Tests failed: interrupted by a restart"],
    ["stop", async (ctx) => {
      ctx.workflow.stopDeploy(ctx.task.id);
    }, "Tests failed: stopped"],
  ];
  for (const [name, fail, reason] of cases) {
    const ctx = setup();
    await built(ctx);
    await fail(ctx);
    assert.deepEqual([task(ctx).stepId, task(ctx).ball.state, task(ctx).ball.reason], ["tests", "needs_me", reason], name);
    assert.equal(outcomeCount(ctx), 0, name);
    await ctx.workflow.reconcileDeploys(ctx.gateway);
    assert.equal(task(ctx).stepId, "tests", name);
  }

  const unstartable = setup();
  unstartable.runner.failStart.error = "spawn /bin/sh ENOENT";
  await built(unstartable);
  assert.deepEqual([task(unstartable).stepId, task(unstartable).ball.reason], ["tests", "Tests failed: couldn't start: spawn /bin/sh ENOENT"]);
  assert.equal(outcomeCount(unstartable), 0);
});

test("Retry (Run Tests) runs the command again without its hooks, and is refused while it runs or while its hooks haven't finished", async () => {
  const ctx = setup(ciTrack({ before: [{ script: "npm run lint", name: "Lint" }] }));
  await built(ctx);
  await finish(ctx, 0);
  await assert.rejects(ctx.workflow.startStepSession(ctx.gateway, ctx.task.id), /Tests is already running/);
  ctx.workflow.stopDeploy(ctx.task.id);
  await ctx.workflow.startStepSession(ctx.gateway, ctx.task.id);
  assert.deepEqual(ctx.runner.starts.map((s) => s.command), ["npm run lint", "npm test", "npm test"]);
  assert.equal(task(ctx).ball.reason, "Tests running: npm test");

  const hooked = setup(ciTrack({ before: [{ script: "npm run lint", name: "Lint" }] }));
  await built(hooked);
  await assert.rejects(hooked.workflow.startStepSession(hooked.gateway, hooked.task.id), /Tests's hooks haven't finished|Tests' hooks haven't finished/);
});

test("a run by hand routes its outcome but isn't counted by the loop cap; every run counts for {round}", async () => {
  const ctx = setup(ciTrack({ routes: { issues: "tests" } }));
  await built(ctx);
  ctx.workflow.stopDeploy(ctx.task.id);
  await ctx.workflow.startStepSession(ctx.gateway, ctx.task.id);
  assert.deepEqual([ctx.store.stepVisits(ctx.task.id, "tests"), ctx.store.stepRunCount(ctx.task.id, "tests")], [1, 2]);
  await finish(ctx, 0);
  assert.equal(task(ctx).stepId, "review");
});

test("Tests routing issues to itself stops looping on the 4th visit; Build ↔ Tests stops after 3 rounds", async () => {
  const self = setup(ciTrack({ routes: { issues: "tests" } }));
  await built(self);
  for (let i = 0; i < 3; i++) await finish(self, 1, `fail ${i}`);
  assert.equal(self.runner.starts.length, 3);
  assert.ok(summaries(self).includes("Stopped looping: Tests has already run 3 times. Over to you."));
  assert.deepEqual([task(self).stepId, task(self).ball.reason], ["tests", "Tests failed (exit 1)"]);

  const loop = setup();
  const build = await built(loop);
  for (let round = 2; round <= 4; round++) {
    await finish(loop, 1, "red");
    if (task(loop).stepId !== "build") break;
    await report(loop, build, "done", "Fixed", `b${round}`);
  }
  assert.ok(summaries(loop).includes("Stopped looping: Build has already run 3 times. Over to you."), summaries(loop).join("\n"));
});

test("moving Tests on mid-run stops it, as deleting the task does; archiving is refused while it runs", async () => {
  const ctx = setup();
  await built(ctx);
  const run = ctx.runner.last();
  await assert.rejects(async () => ctx.store.archiveTask(ctx.task.id, "you"), /is running Tests/);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: false });
  assert.deepEqual(ctx.runner.stopped, [run]);
  assert.ok(summaries(ctx).includes("Tests stopped: the task left Tests"));

  const deleted = setup();
  await built(deleted);
  await deleted.workflow.leaving(deleted.gateway, deleted.task.id);
  deleted.store.deleteTask(deleted.task.id);
  assert.deepEqual(deleted.runner.stopped, [deleted.runner.last()]);
});

test("a {commands.test} the project lacks: optional skips Tests along done with a note; otherwise the task waits with the project-file message", async () => {
  const optional = setup(ciTrack({ script: "{commands.test}", optional: true }));
  await built(optional);
  assert.equal(task(optional).stepId, "review");
  assert.ok(summaries(optional).includes("Tests skipped: this project defines no test command; add one to .paseo/multitrack.yaml"), summaries(optional).join("\n"));

  const needed = setup(ciTrack({ script: "{commands.test}" }));
  await built(needed);
  assert.deepEqual([task(needed).stepId, task(needed).ball.state, task(needed).ball.reason], ["tests", "needs_me", "Tests can't run: this project defines no test command; add one to .paseo/multitrack.yaml"]);
  assert.equal(needed.runner.starts.length, 0);

  const defined = setup(ciTrack({ script: "{commands.test} --ci" }), { commands: { test: { command: "npm test" } } });
  await built(defined);
  assert.equal(defined.runner.starts[0]!.command, "npm test --ci");
});

test("Create and start, and Start from Backlog, run a track whose first step is a script step", async () => {
  const track = parseTrack({ id: "ci", name: "CI", steps: [{ id: "tests", name: "Tests", script: "npm test" }, { id: "review", name: "Review", prompt: "Review", exit: "auto" }] });
  const ctx = setup(track);
  const started = await ctx.workflow.startFirstStep(ctx.gateway, ctx.task.id);
  assert.deepEqual([started.error, started.waiting, started.step.id, task(ctx).stepId], [null, "Tests running: npm test", "tests", "tests"]);
  assert.equal(ctx.createdWorkspaces.length, 1, "the task's workspace is created for the command");
  assert.equal(ctx.runner.starts[0]!.cwd, "/worktrees/task");

  const fromBacklog = setup(track);
  await fromBacklog.workflow.startStepSession(fromBacklog.gateway, fromBacklog.task.id);
  assert.deepEqual([task(fromBacklog).stepId, fromBacklog.runner.starts.length], ["tests", 1]);
});

test("an adopted PR's task runs its first script step in a worktree on the PR's branch, with the PR's variables", async () => {
  const track = parseTrack({ id: "ci", name: "CI", steps: [{ id: "wait-ci", name: "Wait for CI", script: "gh pr checks \"$MULTITRACK_PR_NUMBER\" --watch" }, { id: "review", name: "Review" }] });
  const ctx = setup(track);
  const adopted = ctx.store.createTask({ title: "Bump vite", description: "", trackId: "ci", projectPath: "/repo", projectName: "repo", adopt: { pr: { number: 205, url: "https://github.com/o/r/pull/205", state: "open" }, branch: "dependabot/npm_and_yarn/vite-6.1.0", base: "main", author: "app/dependabot" } });
  await ctx.workflow.startFirstStep(ctx.gateway, adopted.id);
  assert.deepEqual(ctx.fetched, [{ projectPath: "/repo", branch: "dependabot/npm_and_yarn/vite-6.1.0" }]);
  assert.deepEqual(ctx.createdWorkspaces.map((w) => [w.base, w.checkoutBranch]), [["main", "dependabot/npm_and_yarn/vite-6.1.0"]]);
  const env = ctx.runner.starts[0]!.env;
  assert.deepEqual([env.MULTITRACK_PR_NUMBER, env.MULTITRACK_PR_URL, env.MULTITRACK_BASE], ["205", "https://github.com/o/r/pull/205", "main"]);
});

test("the task page reads the running command's output so far", async () => {
  const ctx = setup();
  await built(ctx);
  ctx.runner.output.set(ctx.runner.last(), "ok 1\n");
  assert.equal(ctx.workflow.scripts.output(ctx.task.id), "ok 1");
  // Only the saved tail's size goes to the page each poll, never everything captured so far.
  ctx.runner.output.set(ctx.runner.last(), Array.from({ length: 3000 }, (_, i) => `ok ${i + 1}`).join("\n"));
  const live = ctx.workflow.scripts.output(ctx.task.id)!.split("\n");
  assert.deepEqual([live.length, live[0], live.at(-1)], [200, "ok 2801", "ok 3000"]);
  await finish(ctx, 0);
  assert.equal(ctx.workflow.scripts.output(ctx.task.id), null);
});

test("a long failing run's ball starts with the verdict and ends with the output's last lines, so the FAIL line shows in previews", async () => {
  const ctx = setup(ciTrack({ routes: {} }));
  await built(ctx);
  const long = Array.from({ length: 3000 }, (_, i) => `ok ${i + 1} - ${"x".repeat(i % 7 === 0 ? 1500 : 20)}`);
  await finish(ctx, 1, [...long, "FAIL board renders"].join("\n") + "\n");
  assert.equal(task(ctx).ball.message, `\`npm test\` failed (exit 1)\n\n\`\`\`\n${long.slice(-2).join("\n")}\nFAIL board renders\n\`\`\``);
  // The outcome a send-back gives still carries the whole saved tail (up to 200 lines / 16 KB).
  const output = [...long, "FAIL board renders"].join("\n");
  assert.equal(ctx.store.latestOutcome(ctx.task.id)!.message, scriptReport("npm test", 1, reportTail(output)));
  assert.ok(ctx.store.latestOutcome(ctx.task.id)!.message.split("\n").length > 50);
});

// Request changes' detour (decision 28): script steps after the changes step still run, and Skip
// Review skips the first other step.

/** Build → Tests (script) → Review → QA → Check, a human step whose Request changes goes to Build. */
function detourTrack(): PromptedTrack {
  return parseTrack({
    id: "ci",
    name: "CI",
    steps: [
      { id: "build", name: "Build", prompt: "Build it", exit: "auto" },
      { id: "tests", name: "Tests", script: "npm test", routes: { issues: "build" } },
      { id: "review", name: "Review", prompt: "Review it", exit: "auto" },
      { id: "qa-agent", name: "QA", prompt: "Record it", exit: "auto" },
      { id: "check", name: "Check", changes: "build" },
    ],
  });
}

/** Builds, tests, reviews and records the task, so it waits in Check. */
async function reachCheck(ctx: Ctx): Promise<string> {
  const build = await built(ctx);
  await finish(ctx, 0, "all passed\n");
  await report(ctx, ctx.created.at(-1)!.agentId, "done", "Looks good", "r1");
  await report(ctx, ctx.created.at(-1)!.agentId, "done", "Recorded", "q1");
  assert.equal(task(ctx).stepId, "check");
  return build;
}

/** Build's session reports done again after a request. */
async function rebuilt(ctx: Ctx, build: string, message: string, turn: string) {
  ctx.workflow.onTurnStarted(build, `${turn}-start`);
  await report(ctx, build, "done", message, turn);
}

const reviews = (ctx: Ctx) => ctx.created.filter((c) => c.stepId === "review").length;

test("Check offers Skip Review, not Skip Tests: the script step after Build isn't the one skipped", () => {
  const track = detourTrack();
  const step = humanStep(track, { stepId: "check", pr: null });
  assert.equal(step?.requestChanges?.skipLabel, "Skip Review");
});

test("Request changes with Skip Review runs Build → Tests → QA → Check, and Build's footer says done → Tests", async () => {
  const ctx = setup(detourTrack());
  const build = await reachCheck(ctx);
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  assert.ok(summaries(ctx).includes("Changes requested in Check: Pager skips the last page · Review skipped"), summaries(ctx).join("\n"));
  assert.match(ctx.sent.at(-1)!.text, /Where each outcome sends the task: done → Tests;/);
  await rebuilt(ctx, build, "Fixed the pager", "c1");
  assert.equal(task(ctx).stepId, "tests");
  await finish(ctx, 0, "all passed\n");
  assert.equal(task(ctx).stepId, "qa-agent");
  await report(ctx, ctx.created.at(-1)!.agentId, "done", "Recorded again", "q2");
  assert.equal(task(ctx).stepId, "check");
  assert.equal(reviews(ctx), 1, "Review didn't run again");
});

test("Request changes without Skip Review runs Build → Tests → Review", async () => {
  const ctx = setup(detourTrack());
  const build = await reachCheck(ctx);
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page", { skipReview: false });
  await rebuilt(ctx, build, "Fixed the pager", "c1");
  await finish(ctx, 0, "all passed\n");
  assert.equal(task(ctx).stepId, "review");
  assert.equal(reviews(ctx), 2);
});

test("a failing Tests during the detour sends the task back to Build and drops the detour, so the next pass goes through Review", async () => {
  const ctx = setup(detourTrack());
  const build = await reachCheck(ctx);
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  await rebuilt(ctx, build, "Fixed the pager", "c1");
  await finish(ctx, 1, "not ok 3 pager\n");
  assert.equal(task(ctx).stepId, "build");
  await rebuilt(ctx, build, "Fixed the test", "c2");
  assert.equal(task(ctx).stepId, "tests");
  await finish(ctx, 0, "all passed\n");
  assert.equal(task(ctx).stepId, "review");
});

test("a trivial conflict resolution also passes through Tests on its way to QA", async () => {
  const ctx = setup(detourTrack());
  const build = await reachCheck(ctx);
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Rebase onto main", { resolveConflicts: true });
  await rebuilt(ctx, build, "Verdict: trivial\nRenumbered a decision", "c1");
  assert.equal(task(ctx).stepId, "tests");
  await finish(ctx, 0, "all passed\n");
  assert.equal(task(ctx).stepId, "qa-agent");
  assert.equal(reviews(ctx), 1);
});
