import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:net";
import { trackSource, type PromptedHookSession, type PromptedTrack, type TrackSource } from "../shared/tracks.ts";
import { BUILTIN_PROMPTED_TRACKS } from "./fixtures/templates.ts";
import { Store } from "../server/store.ts";
import { Workflow } from "../server/workflow.ts";
import { humanStep } from "../shared/human-step.ts";
import { withPort, type Commands } from "../shared/qa.ts";
import { join } from "node:path";
import { projectValues, type ProjectLookup } from "../server/project-values.ts";
import { checkout, fakeGateway, fakeGh, fakeRunner } from "./fakes.ts";

// Step hooks (FEAT-365): every step runs its `before` hooks on each entry, in order, and its own
// work waits for them. On the Workflow seam with an in-memory Store and a fake Paseo.

/** The Quick track (Build → Review → QA → Tests & QA → Deploy → Done) with `before` hooks on steps. */
function trackWith(hooks: Record<string, PromptedHookSession[]>): TrackSource<PromptedTrack> {
  const quick = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "quick")!;
  const steps = quick.steps.map((c) => (hooks[c.id] ? { ...c, before: hooks[c.id] } : c));
  return trackSource([{ ...quick, steps }, ...BUILTIN_PROMPTED_TRACKS.filter((t) => t.id !== "quick")]);
}

function setup(tracks: TrackSource<PromptedTrack>, options: { commands?: Commands; prompts?: Record<string, string>; project?: (worktree: string | null, projectPath: string, port?: number) => Promise<ProjectLookup> } = {}) {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 10, 11, 0, 0, tick++)).toISOString();
  const db = new DatabaseSync(":memory:");
  const store = new Store(db, tracks, now);
  const runner = fakeRunner();
  const { commands = {}, prompts = {} } = options;
  const project = options.project ?? (async () => ({ state: "ok" as const, commands, prompts }));
  const workflow = new Workflow(store, tracks, () => [], { runner: runner.runner, now: () => Date.UTC(2026, 10, 11, 12), gh: fakeGh().exec, project });
  const deploys = workflow.deploys;
  const fake = fakeGateway();
  const task = store.createTask({ title: "Playlist import", description: "Import playlists", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  return { ...fake, store, workflow, runner, deploys, task, db, tracks };
}

type Ctx = ReturnType<typeof setup>;

const completed = { kind: "completed" } as const;
const withAutomation = { stopRunning: true, runAutomation: true } as const;
const summaries = (ctx: Ctx) => ctx.store.events(ctx.task.id).map((e) => e.summary);
const look = (prompt = "Look first"): PromptedHookSession => ({ kind: "agent", name: "Look", prompt });

/** Ends the turn of `agentId` with a report. */
async function report(ctx: Ctx, agentId: string, kind: "done" | "issues" | "question" | "blocked", message: string, turn: string) {
  ctx.workflow.reportOutcome(agentId, { kind, message });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, turn, completed, null);
}

const role = (ctx: Ctx, agentId: string) => {
  const agent = ctx.store.agent(agentId)!;
  return agent.role === "hook" ? `hook:${agent.hook}` : `${agent.role}:${agent.stepId}`;
};

test("Build's agent starts only once its hook agent reports done, and the hook's footer says what its report does", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look"]);
  assert.match(ctx.created[0]!.prompt, /Where each outcome sends the task: done lets Build's own work start; issues, question or blocked stop the task here for the developer\. Your report never moves the task\.$/);

  await report(ctx, ctx.created[0]!.agentId, "done", "Looks fine", "l1");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "step:build"]);
  assert.equal(ctx.created[1]!.workspaceId, "wks_1", "Build's agent joins the workspace the hook created");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
});

test("a hook reporting issues, question or blocked, or failing its turn, stops the task in Build under Needs you, and Build's agent doesn't start", async () => {
  for (const kind of ["issues", "question", "blocked"] as const) {
    const ctx = setup(trackWith({ build: [look()] }));
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
    await report(ctx, ctx.created[0]!.agentId, kind, "Lint is red", "l1");
    const task = ctx.store.getTask(ctx.task.id);
    assert.deepEqual([task.stepId, task.wrapup?.state, task.wrapup?.detail], ["build", "needs_you", `the agent reported ${kind}`], kind);
    assert.equal(task.ball.state, "needs_me", kind);
    assert.equal(ctx.created.length, 1, kind);
  }
  const failed = setup(trackWith({ build: [look()] }));
  await failed.workflow.move(failed.gateway, failed.task.id, "build", withAutomation);
  await failed.workflow.onTurnEnded(failed.gateway, failed.created[0]!.agentId, "l1", { kind: "failed", error: { message: "rate limited" } }, null);
  assert.deepEqual([failed.store.getTask(failed.task.id).wrapup?.state, failed.created.length], ["failed", 1]);
  assert.equal(summaries(failed)[0], "Look failed: the agent failed: rate limited");
});

test("Retry on a failed hook starts a fresh hook session; Skip goes on to Build's agent; neither counts toward the visit cap", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.created[0]!.agentId, "l1", { kind: "failed", error: { message: "rate limited" } }, null);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "hook:Look"]);
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.created[1]!.agentId, "l2", { kind: "failed", error: { message: "rate limited" } }, null);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "hook:Look", "step:build"]);
  assert.equal(summaries(ctx).find((s) => s.startsWith("Skipped")), "Skipped: Look");
  assert.equal(ctx.store.stepVisits(ctx.task.id, "build"), 1);
});

test("Retry on a hook agent waiting on you stops its session first, and starts the hook again", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  const first = ctx.created[0]!.agentId;
  await report(ctx, first, "question", "Which linter?", "l1");
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  assert.equal(ctx.store.agent(first)?.state, "canceled");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "hook:Look"]);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "running");
  await report(ctx, ctx.created[1]!.agentId, "done", "Fine", "l2");
  assert.equal(role(ctx, ctx.created[2]!.agentId), "step:build");
});

test("after Retry, Build's agent starts once, and its done enters Review, whose hook then runs before Review's agent", async () => {
  const ctx = setup(trackWith({ build: [look()], review: [{ kind: "agent", name: "Scan", prompt: "Scan the diff" }] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.created[0]!.agentId, "l1", { kind: "failed", error: { message: "rate limited" } }, null);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  await report(ctx, ctx.created[1]!.agentId, "done", "Fine", "l2");
  const build = ctx.created[2]!.agentId;
  await report(ctx, build, "done", "Built", "b1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "hook:Look", "step:build", "hook:Scan"]);
  await report(ctx, ctx.created[3]!.agentId, "done", "Clean", "s1");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "hook:Look", "step:build", "hook:Scan", "step:review"]);
  // Clicking again after the list moved on changes nothing.
  await assert.rejects(ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip"), /nothing to skip/);
  assert.equal(ctx.created.length, 5);
});

test("two hooks run in order: the second starts only once the first is done, and the step's agent after both", async () => {
  const ctx = setup(trackWith({ build: [look(), { kind: "agent", name: "Scan", prompt: "Scan" }] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look"]);
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Look running (1/2)");
  await report(ctx, ctx.created[0]!.agentId, "done", "Fine", "l1");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "hook:Scan"]);
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Scan running (2/2)");
  await report(ctx, ctx.created[1]!.agentId, "done", "Fine", "s1");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "hook:Scan", "step:build"]);
});

test("a hook's question is answered from the tracker like any agent's, and its session carries the list on", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  const hook = ctx.created[0]!.agentId;
  const questions = [{ text: "Strict mode?", recommended: "Yes", options: [] }];
  ctx.workflow.reportOutcome(hook, { kind: "question", message: "One thing.", questions });
  await ctx.workflow.onTurnEnded(ctx.gateway, hook, "l1", completed, null);
  await ctx.workflow.answerQuestions(ctx.gateway, ctx.task.id, questions, [{ choices: [], text: "Yes" }]);
  assert.equal(ctx.sent.at(-1)?.agentId, hook);
  ctx.workflow.onTurnStarted(hook, "l2");
  await report(ctx, hook, "done", "Strict it is", "l2");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "step:build"]);
});

test("Create and start into Build with a hook opens no session and no error: its agent starts after the hook, with the prompt addition", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  const started = await ctx.workflow.startFirstStep(ctx.gateway, ctx.task.id, { append: "Mind the pager" });
  assert.deepEqual([started.session, started.error, started.waiting], [null, null, "Build's hooks are running; its agent starts after them"]);
  await report(ctx, ctx.created[0]!.agentId, "done", "Fine", "l1");
  const build = ctx.created[1]!;
  assert.equal(role(ctx, build.agentId), "step:build");
  assert.match(build.prompt, /Mind the pager/);
  assert.ok(summaries(ctx).includes("Added to the prompt: Mind the pager"));
});

test("Create and start into Build whose hook fails at once says nothing about hooks running", async () => {
  const ctx = setup(trackWith({ build: [look("Run {commands.lint}")] }));
  const started = await ctx.workflow.startFirstStep(ctx.gateway, ctx.task.id);
  assert.deepEqual([started.task.wrapup?.state, started.session, started.waiting], ["failed", null, null]);
});

test("Create and start on an optional first step skipped for a missing command starts the next step with the prompt addition, and says so", async () => {
  const quick = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "quick")!;
  const steps = quick.steps.map((c) => (c.id === "build" ? { ...c, optional: true as const, prompt: "Run {commands.lint}" } : c));
  const ctx = setup(trackSource([{ ...quick, steps }]));
  const started = await ctx.workflow.startFirstStep(ctx.gateway, ctx.task.id, { append: "Mind the pager" });
  assert.deepEqual([started.task.stepId, started.step.name, started.error, started.waiting], ["review", "Review", null, null]);
  assert.equal(started.session?.agentId, ctx.created[0]!.agentId);
  assert.equal(role(ctx, ctx.created[0]!.agentId), "step:review");
  assert.match(ctx.created[0]!.prompt, /Mind the pager/);
});

test("Start session from Backlog enters Build: the provider pick waits with the hooks, and the agent starts on it after them", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  const started = await ctx.workflow.startStepSession(ctx.gateway, ctx.task.id, { provider: "codex/gpt-5", mode: "full-access" });
  assert.deepEqual([started.agentId, started.workspaceId, started.task.stepId], [null, null, "build"]);
  await report(ctx, ctx.created[0]!.agentId, "done", "Fine", "l1");
  assert.deepEqual(ctx.created[1]!.agent.pick, { provider: "codex", model: "gpt-5", mode: "full-access" });
});

test("while Build's hooks haven't finished, Start session is refused; once they have, a start by hand runs no hooks", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  const refused = { message: "Build's hooks haven't finished: Retry or Skip them first" };
  await assert.rejects(ctx.workflow.startStepSession(ctx.gateway, ctx.task.id), refused);
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.created[0]!.agentId, "l1", { kind: "failed", error: { message: "rate limited" } }, null);
  await assert.rejects(ctx.workflow.startStepSession(ctx.gateway, ctx.task.id), refused);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  const build = ctx.created[1]!.agentId;
  await report(ctx, build, "question", "Which DB?", "b1");
  const again = await ctx.workflow.startStepSession(ctx.gateway, ctx.task.id, { provider: "claude" });
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "step:build", "step:build"]);
  assert.equal(again.agentId, ctx.created[2]!.agentId);
});

test("on Tests & QA with a hook, Done with and Merge PR are refused while it runs; Request changes and a move by hand stay", async () => {
  const ctx = setup(trackWith({ test: [look()], deploy: [{ kind: "agent", name: "Notes", prompt: "Write release notes" }] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  const refused = { message: "Tests & QA's hooks haven't finished: Retry or Skip them first" };
  await assert.rejects(ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id), refused);
  ctx.store.recordPullRequest(ctx.task.id, { number: 12, url: "https://github.com/me/repo/pull/12", state: "open" });
  await assert.rejects(ctx.workflow.startMerge(ctx.gateway, ctx.task.id, { headSha: "abc", baseBranch: "main", method: "squash" }), refused);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: true, runAutomation: false });
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
});

test("moving out mid-hook stops its session, and entering again runs the list from the top", async () => {
  const ctx = setup(trackWith({ build: [look(), { kind: "agent", name: "Scan", prompt: "Scan" }] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  await report(ctx, ctx.created[0]!.agentId, "done", "Fine", "l1");
  const scan = ctx.created[1]!.agentId;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: false, runAutomation: false });
  assert.ok(ctx.stopped.includes(scan));
  assert.equal(ctx.store.agent(scan)?.state, "canceled");
  assert.ok(summaries(ctx).includes("Scan stopped: the task left Build"));
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup, null);

  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "hook:Scan", "hook:Look"]);
});

test("a hook's session that can't be stopped is noted as still running, and the move goes ahead", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  const hook = ctx.created[0]!.agentId;
  ctx.gateway.stop = async () => {
    throw new Error("spawn paseo ENOENT");
  };
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: false, runAutomation: false });
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.ok(summaries(ctx).includes("Couldn't stop the Look agent: spawn paseo ENOENT; stop it in its session"));
  assert.ok(!summaries(ctx).includes("Look stopped: the task left Build"));
  assert.equal(ctx.store.agent(hook)?.state, "working");
});

test("stop the running agent and move: a stop that fails is noted, and the move goes ahead", async () => {
  const ctx = setup(trackWith({}));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.equal(ctx.created.length, 1);
  ctx.gateway.stop = async () => {
    throw new Error("spawn paseo ENOENT");
  };
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: false });
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.ok(summaries(ctx).includes("Couldn't stop the Build agent: spawn paseo ENOENT; stop it in its session"));
});

test("a move without automation runs no hooks, and offers no Retry or Skip", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  assert.equal(ctx.created.length, 0);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup, null);
  await assert.rejects(ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip"), { message: "Build has no hooks to run." });
  // Nothing is left to finish: a start by hand works, and runs no hooks.
  await ctx.workflow.startStepSession(ctx.gateway, ctx.task.id);
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["step:build"]);
});

/** The same database and Paseo after a daemon restart: a new Workflow, nothing in memory. */
function restarted(ctx: Ctx) {
  const store = new Store(ctx.db, ctx.tracks, () => new Date(Date.UTC(2026, 10, 11, 1)).toISOString());
  return { store, workflow: new Workflow(store, ctx.tracks, () => [], { runner: ctx.runner.runner, gh: fakeGh().exec }) };
}

test("after a restart, a hook whose turn ended while the tracker was down carries the list on, and Build's agent starts exactly once", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  const hook = ctx.created[0]!.agentId;
  ctx.workflow.reportOutcome(hook, { kind: "done", message: "Fine" });
  const later = restarted(ctx);
  const turn = { turnId: "l1", stateSeq: later.store.stateSeq(hook), outcome: completed, lastText: null };
  await later.workflow.onMissedTurnEnd(ctx.gateway, hook, turn);
  await later.workflow.onTurnEnded(ctx.gateway, hook, "l1", completed, null);
  await later.workflow.hooks.reconcile(ctx.gateway);
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "step:build"]);
});

test("after a restart, a hook whose end was recorded but not applied, or a list that finished just before, starts Build's agent once", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  const hook = ctx.created[0]!.agentId;
  ctx.workflow.reportOutcome(hook, { kind: "done", message: "Fine" });
  // The tracker went down between recording the turn's end and carrying the list on.
  ctx.store.setAgentState(hook, "finished");
  const later = restarted(ctx);
  await later.workflow.hooks.reconcile(ctx.gateway);
  await later.workflow.hooks.reconcile(ctx.gateway);
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Look", "step:build"]);

  const cut = setup(trackWith({ build: [look()] }));
  await cut.workflow.move(cut.gateway, cut.task.id, "build", withAutomation);
  // The list finished, and the tracker went down before Build's agent started.
  const wrapup = cut.store.currentWrapup(cut.task.id)!;
  cut.store.updateWrapup(wrapup.id, { state: "done", position: 1, agentId: null });
  const again = restarted(cut);
  await again.workflow.hooks.reconcile(cut.gateway);
  await again.workflow.hooks.reconcile(cut.gateway);
  assert.deepEqual(cut.created.map((c) => role(cut, c.agentId)), ["hook:Look", "step:build"]);
});

// --- Rework waits for the hooks (FEAT-365 decision 4) ---

/** A task in Tests & QA whose Build session wrote the code; Build has a Look hook, which entering Build runs. */
async function reachTestsWithBuildSession(hooks: Record<string, PromptedHookSession[]> = { build: [look()] }) {
  const ctx = setup(trackWith(hooks));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId: build } = await ctx.workflow.startStepSession(ctx.gateway, ctx.task.id);
  await report(ctx, build!, "question", "Anything else?", "b1");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: true, runAutomation: false });
  return { ...ctx, build: build! };
}

test("Request changes into a Build whose hook fails keeps the feedback; Skip delivers it to Build's session, with Skip Review's footer", async () => {
  const ctx = await reachTestsWithBuildSession();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  const hook = ctx.created.at(-1)!.agentId;
  assert.equal(role(ctx, hook), "hook:Look");
  assert.ok(!ctx.sent.some((s) => s.agentId === ctx.build), "nothing reaches Build's session while its hooks run");
  await report(ctx, hook, "issues", "Lint is red", "l1");
  assert.ok(!ctx.sent.some((s) => s.agentId === ctx.build));

  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  const delivered = ctx.sent.find((s) => s.agentId === ctx.build)!;
  assert.match(delivered.text, /Pager skips the last page/);
  assert.match(delivered.text, /Where each outcome sends the task: done → QA;/);
  ctx.workflow.onTurnStarted(ctx.build, "b2");
  await report(ctx, ctx.build, "done", "Fixed", "b2");
  // The detour skips Review; QA, optional without a qa command, passes on to Tests & QA.
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test", "the detour still applies");
  assert.ok(!summaries(ctx).some((s) => s.includes("→ Review")));
});

test("a send-back from Review into a Build whose hook fails waits the same way, and Retry delivers it", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  await report(ctx, ctx.created[0]!.agentId, "done", "Fine", "l1");
  const build = ctx.created[1]!.agentId;
  await report(ctx, build, "done", "Built", "b1");
  const review = ctx.created[2]!.agentId;
  await report(ctx, review, "issues", "The pager is off by one", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  const second = ctx.created[3]!.agentId;
  assert.equal(role(ctx, second), "hook:Look");
  assert.ok(summaries(ctx).includes("Sent back from Review: The pager is off by one"));
  await ctx.workflow.onTurnEnded(ctx.gateway, second, "l2", { kind: "failed", error: { message: "rate limited" } }, null);
  assert.ok(!ctx.sent.some((s) => s.agentId === build));
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  await report(ctx, ctx.created[4]!.agentId, "done", "Fine", "l3");
  assert.match(ctx.sent.find((s) => s.agentId === build)!.text, /The pager is off by one/);
});

test("a conflict resolution waits for Build's hooks too, and keeps its pending verdict", async () => {
  const ctx = await reachTestsWithBuildSession();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Rebase onto main", { resolveConflicts: true, prBase: "release" });
  assert.ok(!ctx.sent.some((s) => s.agentId === ctx.build));
  await report(ctx, ctx.created.at(-1)!.agentId, "done", "Fine", "l1");
  const sent = ctx.sent.find((s) => s.agentId === ctx.build)!;
  assert.match(sent.text, /release/);
  assert.equal(ctx.store.lastRun(ctx.task.id, "build", ctx.build)?.resolution, "pending");
});

test("moving the task away while its hooks run drops the feedback, with a note, and nothing is sent later", async () => {
  const ctx = await reachTestsWithBuildSession();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  const hook = ctx.created.at(-1)!.agentId;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: true, runAutomation: false });
  assert.ok(summaries(ctx).includes("Feedback dropped: the task left Build before its hooks finished"));
  await report(ctx, hook, "done", "Fine", "l1");
  assert.ok(!ctx.sent.some((s) => s.agentId === ctx.build));
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
});

test("if Build's agent can't start after its hooks, the task returns to Tests & QA with the note", async () => {
  const ctx = setup(trackWith({ build: [look()] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: true, runAutomation: false });
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  const create = ctx.gateway.createAgent;
  ctx.gateway.createAgent = async () => {
    throw new Error("no provider");
  };
  ctx.store.setOutcome(ctx.created[0]!.agentId, { kind: "done", message: "Fine" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.created[0]!.agentId, "l1", completed, null);
  ctx.gateway.createAgent = create;
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  assert.ok(summaries(ctx).includes("Couldn't start the Build agent: no provider. Back to Tests & QA; your feedback wasn't sent."));
});

test("without hooks, a Request changes whose agent can't start still throws to the form", async () => {
  const ctx = setup(trackWith({}));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: true, runAutomation: false });
  ctx.gateway.createAgent = async () => {
    throw new Error("no provider");
  };
  await assert.rejects(ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager"), { message: "Couldn't start the Build agent: no provider" });
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
});

test("Request changes while Tests & QA's own hook runs moves the task to Build and stops that hook", async () => {
  const ctx = await reachTestsWithBuildSession({ test: [{ kind: "agent", name: "Record", prompt: "Record a video" }] });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  const record = ctx.created.at(-1)!.agentId;
  assert.equal(role(ctx, record), "hook:Record");
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager");
  assert.ok(ctx.stopped.includes(record));
  assert.ok(summaries(ctx).includes("Record stopped: the task left Tests & QA"));
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.match(ctx.sent.find((s) => s.agentId === ctx.build)!.text, /Pager/);
});

test("archiving is refused while Build's hooks run; once a hook has failed, archiving forgets the list and its feedback", async () => {
  const ctx = await reachTestsWithBuildSession();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  const hook = ctx.created.at(-1)!.agentId;
  // A script hook has no session, so only the list says it runs.
  const running = ctx.store.currentWrapup(ctx.task.id)!;
  ctx.store.setAgentState(hook, "finished");
  assert.throws(() => ctx.store.archiveTask(ctx.task.id, "you"), { message: `${ctx.task.key} is running Build's hooks. Wait for it to finish, then archive it.` });
  ctx.store.updateWrapup(running.id, { state: "failed", detail: "exit 1" });
  ctx.store.archiveTask(ctx.task.id, "you");
  const archived = ctx.store.getTask(ctx.task.id);
  assert.equal(archived.wrapup, null);
  assert.ok(summaries(ctx).includes("Feedback dropped: the task was archived before Build's hooks finished"));
  ctx.store.unarchiveTask(ctx.task.id);
  // Nothing is left to finish: a start by hand works, and runs no hooks.
  const again = await ctx.workflow.startStepSession(ctx.gateway, ctx.task.id);
  assert.equal(role(ctx, again.agentId!), "step:build");
});

// --- Script hooks, project commands, optional hooks (FEAT-365 decisions 6 and 7) ---

const LINT: Commands = { lint: { command: "npm run lint" } };
const lint = (over: Partial<Extract<PromptedHookSession, { kind: "script" }>> = {}): PromptedHookSession => ({ kind: "script", name: "Lint", command: "{commands.lint}", ...over });

/** A task with its worktree already bound, so a script has somewhere to run. */
function withWorktree(ctx: Ctx) {
  ctx.store.bindWorkspace(ctx.task.id, "wks_1", "/wt/playlist-import", "main", "worktree");
  return ctx;
}

test("a {commands.lint} script hook runs npm run lint in the worktree; exit 0 carries the list on to Build's agent", async () => {
  const ctx = withWorktree(setup(trackWith({ build: [lint()] }), { commands: LINT }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.deepEqual([ctx.runner.starts[0]?.command, ctx.runner.starts[0]?.cwd], ["npm run lint", "/wt/playlist-import"]);
  assert.ok(summaries(ctx).includes("Lint started: npm run lint"));
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Lint running (1/1)");
  assert.equal(ctx.created.length, 0);
  ctx.runner.finish(ctx.runner.last(), 0, "all clean\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["step:build"]);
});

test("a script hook's non-zero exit or timeout fails it under Needs you with its last lines; Build's agent waits", async () => {
  const ctx = withWorktree(setup(trackWith({ build: [lint()] }), { commands: LINT }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  ctx.runner.finish(ctx.runner.last(), 1, "src/a.ts\n  2 problems\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.wrapup?.state, task.wrapup?.detail, task.wrapup?.run?.outputTail], ["failed", "exit 1", "src/a.ts\n  2 problems"]);
  assert.deepEqual([task.ball.state, task.ball.reason], ["needs_me", "Lint failed: exit 1"]);
  assert.ok(summaries(ctx).includes("Lint failed (exit 1)"));
  assert.equal(ctx.created.length, 0);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  assert.equal(ctx.runner.starts.length, 2);
});

test("a hook that needs a command the project lacks fails with what to add; optional, it's skipped with a note and the list goes on", async () => {
  const failing = withWorktree(setup(trackWith({ build: [lint()] })));
  await failing.workflow.move(failing.gateway, failing.task.id, "build", withAutomation);
  const missing = "this project defines no lint command; add one to .paseo/multitrack.yaml";
  assert.deepEqual([failing.store.getTask(failing.task.id).wrapup?.state, failing.store.getTask(failing.task.id).wrapup?.detail], ["failed", missing]);
  assert.equal(failing.runner.starts.length, 0);

  const agent = withWorktree(setup(trackWith({ build: [look("Run {commands.lint} and read it")] })));
  await agent.workflow.move(agent.gateway, agent.task.id, "build", withAutomation);
  assert.deepEqual([agent.store.getTask(agent.task.id).wrapup?.detail, agent.created.length], [missing, 0]);

  const optional = withWorktree(setup(trackWith({ build: [lint({ optional: true }), { ...look("Run {commands.lint}"), optional: true }] })));
  await optional.workflow.move(optional.gateway, optional.task.id, "build", withAutomation);
  assert.ok(summaries(optional).includes(`Lint skipped: ${missing}`));
  assert.ok(summaries(optional).includes(`Look skipped: ${missing}`));
  assert.deepEqual(optional.created.map((c) => role(optional, c.agentId)), ["step:build"]);
});

test("a hook agent with an optional command the project lacks runs, reading (none set)", async () => {
  const ctx = withWorktree(setup(trackWith({ build: [look("Run {commands.lint?}")] })));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.match(ctx.created[0]!.prompt, /^Run \(none set\)/);
});

// --- {prompts.x}: the project's prompts (FEAT-370) ---

const DEPLOY_PROMPT = "this project defines no deploy prompt, and the prompt library has none; add one to .paseo/multitrack.yaml or the prompt library, or check the name";
const BROKEN: ProjectLookup = { state: "error", error: "qa.url: the URL must start with http:// or https://", file: "/repo/.paseo/multitrack.yaml" };

test("a hook agent's {prompts.deploy} is the project's text, with {task.key} inside it filled", async () => {
  const ctx = setup(trackWith({ build: [look("Plan: {prompts.deploy}")] }), { prompts: { deploy: "Say what deploying {task.key} takes." } });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.match(ctx.created[0]!.prompt, new RegExp(`^Plan: Say what deploying ${ctx.task.key} takes\\.`));
});

test("a hook needing a prompt the project lacks fails with what to add; optional, it's skipped with a note", async () => {
  const failing = setup(trackWith({ build: [look("{prompts.deploy}")] }));
  await failing.workflow.move(failing.gateway, failing.task.id, "build", withAutomation);
  assert.deepEqual([failing.store.getTask(failing.task.id).wrapup?.state, failing.store.getTask(failing.task.id).wrapup?.detail], ["failed", DEPLOY_PROMPT]);

  const optional = setup(trackWith({ build: [{ ...look("{prompts.deploy}"), optional: true }] }));
  await optional.workflow.move(optional.gateway, optional.task.id, "build", withAutomation);
  assert.ok(summaries(optional).includes(`Look skipped: ${DEPLOY_PROMPT}`), summaries(optional).join("\n"));
  assert.deepEqual(optional.created.map((c) => role(optional, c.agentId)), ["step:build"]);
});

test("a project file that doesn't read fails an optional hook that needs a value from it, rather than skipping it", async () => {
  const ctx = withWorktree(setup(trackWith({ build: [lint({ optional: true })] }), { project: async () => BROKEN }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.wrapup?.state, task.wrapup?.detail], ["failed", "/repo/.paseo/multitrack.yaml doesn't read: qa.url: the URL must start with http:// or https://"]);
  assert.equal(ctx.runner.starts.length, 0);
});

// --- Which project file counts once the PR has merged (BUG-381) ---

/** A task whose worktree holds `worktreeFile` and whose main checkout holds `mainFile`, read by the real lookup, with its PR in `state`. */
function withFiles(tracks: TrackSource<PromptedTrack>, worktreeFile: string, mainFile: string, state: "open" | "closed" | "merged") {
  const main = checkout(mainFile);
  const ctx = setup(tracks, { project: async (worktree) => projectValues(worktree, main) });
  ctx.store.bindWorkspace(ctx.task.id, "wks_1", checkout(worktreeFile), "main", "worktree");
  ctx.store.recordPullRequest(ctx.task.id, { number: 137, url: "https://github.com/o/r/pull/137", state });
  return ctx;
}

const MAIN = "prompts:\n  deploy: Deploy from main.\ncommands:\n  lint: npm run lint-main\n";
const WORKTREE = "prompts:\n  deploy: Deploy from the worktree.\ncommands:\n  lint: npm run lint-worktree\n";
// Cut before the format change: a top-level qa: no longer reads.
const STALE = "qa:\n  command: serve\n  url: http://127.0.0.1:{port}/\nprompts:\n  deploy: Deploy from the worktree.\n";

test("once the PR has merged, Deploy plan reads the main checkout's project file, even when the worktree's copy no longer reads", async () => {
  for (const worktreeFile of [STALE, WORKTREE]) {
    const ctx = withFiles(trackWith({}), worktreeFile, MAIN, "merged");
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "deploy", withAutomation);
    assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "running", ctx.store.getTask(ctx.task.id).wrapup?.detail ?? undefined);
    assert.match(ctx.created[0]?.prompt ?? "", /^Deploy from main\./);
  }
});

test("once the PR has merged, a hook's {commands.lint} runs the main checkout's command, still in the worktree", async () => {
  const ctx = withFiles(trackWith({ build: [lint()] }), WORKTREE, MAIN, "merged");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.equal(ctx.runner.starts[0]?.command, "npm run lint-main");
  assert.equal(ctx.runner.starts[0]?.cwd, ctx.store.workspaceDir(ctx.task.id));
});

test("while the PR is open or was closed without merging, the worktree's own project file counts", async () => {
  for (const state of ["open", "closed"] as const) {
    const ctx = withFiles(trackWith({}), WORKTREE, MAIN, state);
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "deploy", withAutomation);
    assert.match(ctx.created[0]?.prompt ?? "", /^Deploy from the worktree\./, state);
  }
});

test("a project file that doesn't read is named by its path, so you know which copy is broken", async () => {
  const ctx = withFiles(trackWith({}), STALE, MAIN, "open");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "deploy", withAutomation);
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.wrapup?.state, task.wrapup?.detail], ["failed", `${join(ctx.store.workspaceDir(ctx.task.id)!, ".paseo/multitrack.yaml")} doesn't read: qa: moved under commands: write it as commands.qa`]);
});

test("an optional agent step whose prompt names a prompt the project lacks is skipped; with a broken file it isn't", async () => {
  const quick = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "quick")!;
  const tracks = trackSource([{ ...quick, steps: quick.steps.map((c) => (c.id === "qa" ? { ...c, prompt: "Record: {prompts.qa-notes}" } : c)) }, ...BUILTIN_PROMPTED_TRACKS.filter((t) => t.id !== "quick")]);
  const skipped = setup(tracks);
  await skipped.workflow.move(skipped.gateway, skipped.task.id, "qa", withAutomation);
  assert.equal(skipped.store.getTask(skipped.task.id).stepId, "test");
  assert.ok(summaries(skipped).includes("QA skipped: this project defines no qa-notes prompt, and the prompt library has none; add one to .paseo/multitrack.yaml or the prompt library, or check the name"));

  const broken = setup(tracks, { project: async () => BROKEN });
  await broken.workflow.move(broken.gateway, broken.task.id, "qa", withAutomation);
  assert.equal(broken.store.getTask(broken.task.id).stepId, "qa");
  assert.ok(summaries(broken).some((s) => s.includes("doesn't read")), summaries(broken).join("\n"));
});

test("a worktree task entering Build from Backlog gets its worktree before the script runs, and Build's agent reuses it", async () => {
  const ctx = setup(trackWith({ build: [lint()] }), { commands: LINT });
  ctx.git.branch = "release/9";
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.deepEqual(ctx.createdWorkspaces.map((w) => [w.workspace, w.base, w.checkoutBranch]), [["worktree", "release/9", undefined]]);
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.workspaceId, "wks_1");
  assert.deepEqual([ctx.store.workspaceDir(ctx.task.id), ctx.store.baseBranch(ctx.task.id), ctx.store.workspaceKind(ctx.task.id)], ["/worktrees/task", "release/9", "worktree"]);
  assert.equal(ctx.runner.starts[0]?.cwd, "/worktrees/task");
  ctx.runner.finish(ctx.runner.last(), 0);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.equal(ctx.created[0]?.workspaceId, "wks_1", "Build's agent joins the worktree the hook made");
  assert.equal(ctx.createdWorkspaces.length, 1);
});

test("on a main-checkout track, a script hook on a task without a workspace runs in the main checkout, recorded as main", async () => {
  const research = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "research")!;
  const tracks = trackSource([{ ...research, steps: research.steps.map((c) => (c.id === "research" ? { ...c, before: [lint()] } : c)) }, ...BUILTIN_PROMPTED_TRACKS.filter((t) => t.id !== "research")]);
  const ctx = setup(tracks, { commands: LINT });
  const task = ctx.store.createTask({ title: "Pick a DB", description: "", trackId: "research", projectPath: "/repo", projectName: "repo" });
  await ctx.workflow.move(ctx.gateway, task.id, "research", withAutomation);
  assert.deepEqual(ctx.createdWorkspaces.map((w) => w.workspace), ["main"]);
  assert.deepEqual([ctx.store.getTask(task.id).workspaceId, ctx.store.workspaceKind(task.id), ctx.store.workspaceDir(task.id)], ["wks_1", "main", null]);
  assert.equal(ctx.runner.starts[0]?.cwd, "/repo");
});

// --- {hooks}: what this entry's hooks found (FEAT-365 decision 5) ---

/** The Quick track with Build's prompt placing `{hooks}`, and Build's hooks. */
function hooksInPrompt(before: PromptedHookSession[]) {
  const tracks = trackWith({ build: before });
  const quick = tracks.find("quick")!;
  const steps = quick.steps.map((c) => (c.id === "build" ? { ...c, prompt: "Build it.\n\n## Checks\n\n{hooks}" } : c));
  return trackSource([{ ...quick, steps }, ...BUILTIN_PROMPTED_TRACKS.filter((t) => t.id !== "quick")]);
}

test("Build's {hooks} lists a passed lint script with its last lines and a skipped agent hook", async () => {
  const ctx = withWorktree(setup(hooksInPrompt([lint(), look()]), { commands: LINT }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  ctx.runner.finish(ctx.runner.last(), 0, "checked 12 files\nall clean\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.created[0]!.agentId, "l1", { kind: "failed", error: { message: "rate limited" } }, null);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  const build = ctx.created.at(-1)!;
  assert.equal(role(ctx, build.agentId), "step:build");
  assert.ok(build.prompt.includes("## Checks\n\n- Lint: passed\n  checked 12 files\n  all clean\n- Look: skipped\n"), build.prompt);
});

test("a step without hooks reads (this step has no hooks); one whose hooks didn't run on this entry says so", async () => {
  const none = setup(hooksInPrompt([]));
  await none.workflow.move(none.gateway, none.task.id, "build", withAutomation);
  assert.match(none.created[0]!.prompt, /## Checks\n\n\(this step has no hooks\)/);

  const manual = setup(hooksInPrompt([look()]));
  await manual.workflow.move(manual.gateway, manual.task.id, "build", { stopRunning: true, runAutomation: false });
  await manual.workflow.startStepSession(manual.gateway, manual.task.id);
  assert.match(manual.created[0]!.prompt, /## Checks\n\n\(the hooks didn't run on this entry\)/);
});

test("a hook agent's own {hooks} lists the hooks before it; a rework block sent to a continued session has no hooks section", async () => {
  const ctx = withWorktree(setup(trackWith({ build: [lint(), look("Earlier: {hooks}")] }), { commands: LINT }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  ctx.runner.finish(ctx.runner.last(), 0, "ok\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.match(ctx.created[0]!.prompt, /^Earlier: - Lint: passed\n {2}ok\n/);

  const rework = await reachTestsWithBuildSession({ build: [look()] });
  await rework.workflow.requestChanges(rework.gateway, rework.task.id, "Pager");
  await report(rework, rework.created.at(-1)!.agentId, "done", "Fine", "l1");
  const sent = rework.sent.find((s) => s.agentId === rework.build)!.text;
  assert.ok(!sent.includes("Look: passed"), sent);
});

// --- `in: project`: a script in the project's main checkout (FEAT-370) ---

const SHIP: Commands = { deploy: { command: "./ship.sh" } };
const ship = (over: Partial<Extract<PromptedHookSession, { kind: "script" }>> = {}): PromptedHookSession => ({ kind: "script", name: "Deploy", command: "{commands.deploy}", inProject: true, ...over });
/** The main checkout's project file defines `commands`; the worktree's defines `worktree`. */
const mainOnly = (commands: Commands, worktree: Commands = {}) => {
  const asked: (string | null)[] = [];
  const project = async (w: string | null): Promise<ProjectLookup> => (asked.push(w), { state: "ok", commands: w === null ? commands : worktree, prompts: {} });
  return { asked, project };
};

test("an in: project script runs in the main checkout with the main checkout's commands, and a worktree-only command doesn't count", async () => {
  const main = mainOnly(SHIP, { deploy: { command: "./worktree-ship.sh" } });
  const ctx = withWorktree(setup(trackWith({ test: [ship()] }), { project: main.project }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  assert.deepEqual([ctx.runner.starts[0]?.command, ctx.runner.starts[0]?.cwd], ["./ship.sh", "/repo"]);
  assert.deepEqual(main.asked, [null]);
  assert.equal(ctx.runner.starts[0]?.env.MULTITRACK_WORKTREE, "/wt/playlist-import");

  const worktreeOnly = mainOnly({}, SHIP);
  const missing = withWorktree(setup(trackWith({ test: [ship()] }), { project: worktreeOnly.project }));
  await missing.workflow.move(missing.gateway, missing.task.id, "test", withAutomation);
  assert.equal(missing.store.getTask(missing.task.id).wrapup?.detail, "this project defines no deploy command; add one to .paseo/multitrack.yaml");
  assert.equal(missing.runner.starts.length, 0);
});

test("an in: project script runs without a workspace: it needs none", async () => {
  const ctx = setup(trackWith({ test: [ship()] }), { commands: SHIP });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  assert.deepEqual([ctx.runner.starts[0]?.cwd, ctx.createdWorkspaces.length], ["/repo", 0]);
});

test("one in: project script per project: another task's waits, naming the holder, and runs once the first finishes; other projects don't wait", async () => {
  const ctx = setup(trackWith({ test: [ship()] }), { commands: SHIP });
  const other = ctx.store.createTask({ title: "Search", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  const elsewhere = ctx.store.createTask({ title: "Docs", description: "", trackId: "quick", projectPath: "/docs", projectName: "docs" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  await ctx.workflow.move(ctx.gateway, other.id, "test", withAutomation);
  await ctx.workflow.move(ctx.gateway, elsewhere.id, "test", withAutomation);
  const waiting = ctx.store.getTask(other.id);
  assert.deepEqual([waiting.wrapup?.state, waiting.wrapup?.detail], ["held", `Waiting: ${ctx.task.key} Playlist import is running Deploy in repo`]);
  assert.deepEqual(ctx.runner.starts.map((s) => s.cwd), ["/repo", "/docs"]);

  ctx.runner.finish(ctx.runner.starts[0]!.id, 0);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.deepEqual(ctx.runner.starts.map((s) => s.cwd), ["/repo", "/docs", "/repo"]);
  assert.equal(ctx.store.getTask(other.id).wrapup?.state, "running");
});

test("while an in: project script runs, the task can't move, be deleted or have its track deleted, and nothing changes", async () => {
  const ctx = withWorktree(setup(trackWith({ test: [ship()] }), { commands: SHIP }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  const before = summaries(ctx).length;
  await assert.rejects(ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation), /Deploy is running in repo\. Wait for its result, or stop it\./);
  assert.throws(() => ctx.store.moveTask(ctx.task.id, "build", "you"), /Deploy is running in repo/);
  assert.throws(() => ctx.store.deleteTask(ctx.task.id), /Deploy is running in repo/);
  // Delete stops the task's runs through leaving() first: that refuses too, or the deploy would be stopped half way.
  await assert.rejects(ctx.workflow.leaving(ctx.gateway, ctx.task.id), /Deploy is running in repo/);
  assert.throws(() => ctx.store.archiveTask(ctx.task.id, "you"), /is running Tests & QA's hooks/);
  await assert.rejects(ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager"), /Deploy is running in repo/);
  assert.deepEqual([ctx.store.getTask(ctx.task.id).stepId, summaries(ctx).length, ctx.runner.stopped.length], ["test", before, 0]);
});

test("an in: project script's exit 0 passes; exit n fails with Retry and Skip; a timeout, a lost process or Stop fails with an unknown result", async () => {
  const ok = setup(trackWith({ test: [ship()] }), { commands: SHIP });
  await ok.workflow.move(ok.gateway, ok.task.id, "test", withAutomation);
  ok.runner.finish(ok.runner.last(), 0);
  await ok.workflow.reconcileDeploys(ok.gateway);
  assert.equal(ok.store.getTask(ok.task.id).wrapup?.state, "done");

  const failed = setup(trackWith({ test: [ship()] }), { commands: SHIP });
  await failed.workflow.move(failed.gateway, failed.task.id, "test", withAutomation);
  failed.runner.finish(failed.runner.last(), 2);
  await failed.workflow.reconcileDeploys(failed.gateway);
  assert.deepEqual([failed.store.getTask(failed.task.id).wrapup?.state, failed.store.getTask(failed.task.id).wrapup?.detail], ["failed", "exit 2"]);
  await failed.workflow.hooks.act(failed.gateway, failed.task.id, "retry");
  assert.equal(failed.runner.starts.length, 2);

  const gone = setup(trackWith({ test: [ship()] }), { commands: SHIP });
  await gone.workflow.move(gone.gateway, gone.task.id, "test", withAutomation);
  gone.runner.gone(gone.runner.last());
  await gone.workflow.reconcileDeploys(gone.gateway);
  assert.match(gone.store.getTask(gone.task.id).wrapup?.detail ?? "", /^The command's process is gone .*: result unknown, it may be half done$/);

  const stopped = setup(trackWith({ test: [ship()] }), { commands: SHIP });
  await stopped.workflow.move(stopped.gateway, stopped.task.id, "test", withAutomation);
  await stopped.workflow.hooks.act(stopped.gateway, stopped.task.id, "stop");
  const task = stopped.store.getTask(stopped.task.id);
  assert.deepEqual([task.wrapup?.state, task.wrapup?.detail, stopped.runner.stopped.length], ["failed", "Stopped by you: result unknown, it may be half done", 1]);
  assert.ok(summaries(stopped).includes("Deploy stopped by you · result unknown"));
  await stopped.workflow.move(stopped.gateway, stopped.task.id, "build", withAutomation);
});

test("Stop is refused unless an in: project script is running", async () => {
  const ctx = withWorktree(setup(trackWith({ build: [lint()] }), { commands: LINT }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  await assert.rejects(ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "stop"), /Nothing is running in the project's main checkout/);
});

test("an in: project script still running when the tracker restarts has its result recorded by the next one", async () => {
  const ctx = setup(trackWith({ test: [ship()] }), { commands: SHIP });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  ctx.runner.finish(ctx.runner.last(), 0, "Reloaded.");
  const later = new Workflow(ctx.store, ctx.tracks, () => [], { runner: ctx.runner.runner, gh: fakeGh().exec, project: async () => ({ state: "ok", commands: SHIP, prompts: {} }) });
  await later.reconcileDeploys(ctx.gateway);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "done");
  assert.ok(summaries(ctx).includes("Deploy finished (exit 0)"));
});

// --- `confirm: true`: a script that waits for your click (FEAT-370) ---

const confirmed = (c: NonNullable<Awaited<ReturnType<Workflow["prepareHook"]>>>) => ({ command: c.command, cwd: c.cwd, timeoutMinutes: c.timeoutMinutes, env: c.env });

test("a confirm script waits under Needs you for your click, and the step's own work waits with it", async () => {
  const ctx = withWorktree(setup(trackWith({ build: [lint({ confirm: true })] }), { commands: LINT }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.wrapup?.state, task.wrapup?.detail, task.wrapup?.confirm], ["held", "Waiting for you to run it", true]);
  assert.deepEqual([task.ball.state, task.ball.reason], ["needs_me", "Lint: waiting for you to run it"]);
  assert.deepEqual([ctx.runner.starts.length, ctx.created.length], [0, 0]);
  await ctx.workflow.hooks.reconcile(ctx.gateway);
  assert.equal(ctx.runner.starts.length, 0, "a recheck doesn't run it");
});

test("the confirmation shows the exact command, where it runs, its time limit and its environment; null once nothing waits", async () => {
  const ctx = setup(trackWith({ test: [ship({ confirm: true, timeoutMinutes: 2 })] }), { commands: SHIP });
  assert.equal(await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id), null);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  const c = (await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!;
  assert.deepEqual([c.name, c.command, c.cwd, c.timeoutMinutes, c.warnings, c.waitingFor], ["Deploy", "./ship.sh", "/repo", 2, ["No PR found for this task"], null]);
  assert.deepEqual(c.env.map((e) => e.name), ["MULTITRACK_TASK_ID", "MULTITRACK_PR_NUMBER", "MULTITRACK_PR_URL", "MULTITRACK_BRANCH", "MULTITRACK_BASE", "MULTITRACK_WORKTREE"]);

  await ctx.workflow.runHook(ctx.gateway, ctx.task.id, confirmed(c));
  assert.deepEqual([ctx.runner.starts[0]?.command, ctx.runner.starts[0]?.cwd], ["./ship.sh", "/repo"]);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "running");
  assert.equal(await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id), null);
});

test("a confirm script on a task without a workspace gets its worktree before asking, and runs where and with what it showed", async () => {
  const ctx = setup(trackWith({ build: [lint({ confirm: true })] }), { commands: LINT });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", withAutomation);
  assert.equal(ctx.createdWorkspaces.length, 1);
  const c = (await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!;
  assert.equal(c.cwd, "/worktrees/task");
  assert.equal(c.env.find((e) => e.name === "MULTITRACK_WORKTREE")?.value, "/worktrees/task");
  await ctx.workflow.runHook(ctx.gateway, ctx.task.id, confirmed(c));
  assert.deepEqual([ctx.runner.starts[0]?.cwd, ctx.runner.starts[0]?.env], [c.cwd, Object.fromEntries(c.env.map((e) => [e.name, e.value]))]);
  assert.equal(ctx.createdWorkspaces.length, 1);
});

test("Run with values that changed since you confirmed is refused, and nothing starts", async () => {
  let commands: Commands = SHIP;
  const ctx = setup(trackWith({ test: [ship({ confirm: true })] }), { project: async () => ({ state: "ok", commands, prompts: {} }) });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  const shown = confirmed((await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!);
  commands = { deploy: { command: "./ship.sh --force" } };
  await assert.rejects(ctx.workflow.runHook(ctx.gateway, ctx.task.id, shown), /Changed since you confirmed\. Confirm again\./);
  commands = SHIP;
  await assert.rejects(ctx.workflow.runHook(ctx.gateway, ctx.task.id, { ...shown, env: [] }), /Changed since you confirmed/);
  assert.equal(ctx.runner.starts.length, 0);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "held");
});

test("a confirm script whose command has {port} runs on the port it showed", async () => {
  let next = 40000;
  const commands: Commands = { deploy: { command: "./ship.sh --port {port}" } };
  const ctx = setup(trackWith({ test: [ship({ confirm: true })] }), { project: async (_w, _p, port) => ({ state: "ok", commands: withPort(commands, port ?? next++), prompts: {} }) });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  const c = (await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!;
  assert.equal(confirmed((await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!).command, c.command, "asking again shows the same port");
  await ctx.workflow.runHook(ctx.gateway, ctx.task.id, confirmed(c));
  assert.equal(ctx.runner.starts[0]?.command, c.command);
});

test("a confirm script asked at the same time twice shows one port, and a remembered port that's taken since is picked again", async () => {
  const commands: Commands = { deploy: { command: "./ship.sh --port {port}" } };
  const ctx = setup(trackWith({ test: [ship({ confirm: true })] }), { project: async (_w, _p, port) => ({ state: "ok", commands: withPort(commands, port ?? 1), prompts: {} }) });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  const [a, b] = await Promise.all([ctx.workflow.prepareHook(ctx.gateway, ctx.task.id), ctx.workflow.prepareHook(ctx.gateway, ctx.task.id)]);
  assert.equal(a!.command, b!.command);
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(Number(a!.command.split(" ").pop()), "127.0.0.1", resolve));
  try {
    const c = (await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!;
    assert.notEqual(c.command, a!.command);
  } finally {
    await new Promise((resolve) => taken.close(resolve));
  }
});

test("Run that loses the project's slot to another task before its script starts waits for your click again", async () => {
  const ctx = setup(trackWith({ test: [ship({ confirm: true })] }), { commands: SHIP });
  const other = ctx.store.createTask({ title: "Search", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  await ctx.workflow.move(ctx.gateway, other.id, "test", withAutomation);
  await ctx.workflow.runHook(ctx.gateway, ctx.task.id, confirmed((await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!));
  // What runHook's own check would refuse, as when the slot is taken just after it.
  await ctx.workflow.hooks.act(ctx.gateway, other.id, "run");
  assert.deepEqual([ctx.store.getTask(other.id).wrapup?.state, ctx.store.getTask(other.id).wrapup?.detail], ["held", "Waiting for you to run it"]);
  assert.deepEqual((await ctx.workflow.prepareHook(ctx.gateway, other.id))?.waitingFor?.taskId, ctx.task.id);
});

test("Run while another task's in: project script holds the slot is refused, naming it", async () => {
  const ctx = setup(trackWith({ test: [ship({ confirm: true })] }), { commands: SHIP });
  const other = ctx.store.createTask({ title: "Search", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  await ctx.workflow.runHook(ctx.gateway, ctx.task.id, confirmed((await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!));
  await ctx.workflow.move(ctx.gateway, other.id, "test", withAutomation);
  const c = (await ctx.workflow.prepareHook(ctx.gateway, other.id))!;
  assert.deepEqual(c.waitingFor, { taskId: ctx.task.id, key: ctx.task.key, title: "Playlist import" });
  await assert.rejects(ctx.workflow.runHook(ctx.gateway, other.id, confirmed(c)), new RegExp(`Waiting: ${ctx.task.key} Playlist import is running Deploy in repo`));
  assert.equal(ctx.runner.starts.length, 1);
});

test("Retry after a confirm script fails asks again; Skip goes on", async () => {
  const ctx = setup(trackWith({ test: [ship({ confirm: true })] }), { commands: SHIP });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  await ctx.workflow.runHook(ctx.gateway, ctx.task.id, confirmed((await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!));
  ctx.runner.finish(ctx.runner.last(), 1);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  assert.deepEqual([ctx.store.getTask(ctx.task.id).wrapup?.state, ctx.runner.starts.length], ["held", 1]);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "done");
});

test("a confirm script whose project lacks its command fails, or with optional is skipped, before asking you", async () => {
  const ctx = setup(trackWith({ test: [ship({ confirm: true, optional: true })] }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", withAutomation);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "done");
  assert.ok(summaries(ctx).includes("Deploy skipped: this project defines no deploy command; add one to .paseo/multitrack.yaml"));
});

// --- The built-in Deploy: an optional human step with two optional hooks (FEAT-370) ---

const builtins = trackSource([...BUILTIN_PROMPTED_TRACKS]);
const step = (ctx: Ctx) => humanStep(builtins.find("quick")!, ctx.store.getTask(ctx.task.id));
const PLAN = "Say what deploying {task.key} takes. Don't deploy anything.";

/** A Quick task sent from Tests & QA into Deploy by "Done with Tests & QA". */
async function intoDeploy(project: { commands?: Commands; prompts?: Record<string, string>; project?: (w: string | null, p: string) => Promise<ProjectLookup> }) {
  const ctx = withWorktree(setup(builtins, project));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: true, runAutomation: false });
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
  return ctx;
}

test("Deploy with a deploy prompt and command: the Deploy plan agent reports, Run Deploy… runs the script in the main checkout, then Done with Deploy", async () => {
  const ctx = await intoDeploy({ commands: SHIP, prompts: { deploy: PLAN } });
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "deploy");
  assert.deepEqual(ctx.created.map((c) => role(ctx, c.agentId)), ["hook:Deploy plan"]);
  assert.match(ctx.created[0]!.prompt, new RegExp(`^Say what deploying ${ctx.task.key} takes\\. Don't deploy anything\\.`));
  assert.match(ctx.created[0]!.prompt, /done lets Deploy go on to its next hook/);
  await report(ctx, ctx.created[0]!.agentId, "done", "Run the migration first.", "p1");
  assert.deepEqual([ctx.store.getTask(ctx.task.id).wrapup?.state, ctx.store.getTask(ctx.task.id).wrapup?.name], ["held", "Deploy"]);
  assert.equal(step(ctx)?.done, null, "Done with Deploy waits for the hooks");

  const c = (await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!;
  assert.deepEqual([c.command, c.cwd], ["./ship.sh", "/repo"]);
  await ctx.workflow.runHook(ctx.gateway, ctx.task.id, confirmed(c));
  ctx.runner.finish(ctx.runner.last(), 0);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.stepId, task.wrapup?.state, step(ctx)?.done?.label], ["deploy", "done", "Done with Deploy → Done"]);
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
});

test("Deploy with only a deploy prompt: the report, then Done with Deploy; with only a command: Run Deploy… straight away", async () => {
  const prompt = await intoDeploy({ prompts: { deploy: PLAN } });
  await report(prompt, prompt.created[0]!.agentId, "done", "Nothing special.", "p1");
  assert.ok(summaries(prompt).includes("Deploy skipped: this project defines no deploy command; add one to .paseo/multitrack.yaml"));
  assert.equal(step(prompt)?.done?.label, "Done with Deploy → Done");

  const command = await intoDeploy({ commands: SHIP });
  assert.equal(command.created.length, 0);
  assert.deepEqual([command.store.getTask(command.task.id).wrapup?.state, command.store.getTask(command.task.id).wrapup?.detail], ["held", "Waiting for you to run it"]);
});

test("Deploy with neither passes straight on to Done with a note, and its cleanup runs", async () => {
  const ctx = await intoDeploy({});
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.stepId, "done");
  assert.ok(summaries(ctx).includes("Deploy skipped: repo defines no deploy prompt or deploy command"), summaries(ctx).join("\n"));
  assert.equal(ctx.created.length, 0);
  assert.deepEqual(ctx.archived, ["wks_1"]);
});

test("a project file that doesn't read never skips Deploy: its hooks fail, and the task waits there", async () => {
  const ctx = await intoDeploy({ project: async () => BROKEN });
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.stepId, task.wrapup?.state, task.wrapup?.name], ["deploy", "failed", "Deploy plan"]);
  assert.match(task.wrapup?.detail ?? "", /^\/repo\/\.paseo\/multitrack\.yaml doesn't read/);
});

test("a track can deploy twice, to staging then production, each taking the project's slot in turn", async () => {
  const quick = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "quick")!;
  const deploy = quick.steps.find((c) => c.id === "deploy")!;
  const stage = (id: string, name: string, command: string) => ({ ...deploy, id, name, before: [{ kind: "script" as const, name, command, optional: true as const, confirm: true as const, inProject: true as const }] });
  const steps = quick.steps.flatMap((c) => (c.id === "deploy" ? [stage("staging", "Staging", "{commands.staging}"), stage("production", "Production", "{commands.production}")] : [c]));
  const ctx = withWorktree(setup(trackSource([{ ...quick, steps }]), { commands: { staging: { command: "./ship.sh staging" }, production: { command: "./ship.sh production" } } }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "staging", withAutomation);
  await ctx.workflow.runHook(ctx.gateway, ctx.task.id, confirmed((await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!));
  ctx.runner.finish(ctx.runner.last(), 0);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "production");
  await ctx.workflow.runHook(ctx.gateway, ctx.task.id, confirmed((await ctx.workflow.prepareHook(ctx.gateway, ctx.task.id))!));
  assert.deepEqual(ctx.runner.starts.map((s) => s.command), ["./ship.sh staging", "./ship.sh production"]);
});
