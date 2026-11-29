import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { BACKLOG, DONE, MERGES_CLEANLY_HOOK, trackSource, type PromptedTrack, type TrackSource } from "../shared/tracks.ts";
import { BUILTIN_PROMPTED_TRACKS, builtinPromptedTracks, builtinTracks } from "./fixtures/templates.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PromptLibrary, SHIPPED_LIBRARY_FILES } from "../server/prompt-library.ts";
import { DEPENDABOT_TEMPLATE } from "./fixtures/templates.ts";
import { ProjectRunError, Store } from "../server/store.ts";
import { Workflow, type AgentGateway } from "../server/workflow.ts";
import type { PrLookup } from "../server/github.ts";
import { snapshotSummary } from "../shared/snapshot.ts";
import type { RequestAction } from "../shared/ball.ts";
import { rebaseFeedback } from "../shared/change-request-prompt.ts";
import { Deploys } from "../server/deploys.ts";
import { PROJECT_FILE } from "../shared/project-file.ts";
import { checkout, execError, fakeGateway, fakeGh, fakeRunner, startSession } from "./fakes.ts";
import { TrackRegistry } from "../server/tracks-registry.ts";
import { createReconciler } from "../server/lifecycle.ts";
import { parseTrack } from "../shared/track-schema.ts";
import { humanStep } from "../shared/human-step.ts";
import { hookFailurePrefill } from "../shared/hook-rows.ts";
import type { Commands } from "../shared/qa.ts";

/** A project with a qa command: the QA step records. Without one, QA is skipped. */
const QA_COMMANDS: Commands = { qa: { command: "npm run dev -- --port 51234", url: "http://127.0.0.1:51234/", notes: "Sign in as demo/demo." } };

/** What the test project deploys with: Deploy then waits at its Run Deploy…, as a step of yours. */
const DEPLOY_COMMANDS: Commands = { deploy: { command: "./deploy.sh" } };

function setup(trackId = "feature", tracks: TrackSource<PromptedTrack> = builtinPromptedTracks, options: { deploys?: false; deletesBranchAfterMerge?: () => Promise<boolean>; commands?: Commands; prompts?: Record<string, string>; library?: PromptLibrary } = {}) {
  let tick = 0;
  /** Moved by tests that need time to pass between the store's writes. */
  let offset = 0;
  const now = () => new Date(Date.UTC(2026, 9, 7, 0, 0, tick++) + offset).toISOString();
  const writes = { count: 0 };
  const store = new Store(new DatabaseSync(":memory:"), tracks, now, { onWrite: () => void writes.count++ });
  const runner = fakeRunner();
  /** The deploy clock (ms), moved by tests to pass deadlines. */
  const clock = { now: Date.UTC(2026, 9, 7, 12) };
  // A broken project file by default: Deploy then stops as a manual step, which most tests walk through.
  const ghCli = fakeGh();
  // A project that deploys by default; `deploys: false` defines nothing for Deploy, which then passes straight on.
  const commands = { ...(options.deploys === false ? {} : DEPLOY_COMMANDS), ...options.commands };
  /** Set by tests to make the project file stop reading. */
  const projectFile = { error: null as string | null };
  /** Called at each pause of the workflow (it never really waits in tests); tests set it to change the world meanwhile. */
  const pauses = { count: 0, then: () => {} };
  const workflow = new Workflow(store, tracks, () => [], { pause: async () => { pauses.count++; pauses.then(); }, runner: runner.runner, now: () => clock.now, gh: ghCli.exec, deletesBranchAfterMerge: options.deletesBranchAfterMerge, library: options.library, project: async () => (projectFile.error ? { state: "error" as const, error: projectFile.error, file: PROJECT_FILE } : { state: "ok" as const, commands, prompts: options.prompts ?? {} }) });
  const deploys = workflow.deploys;
  const fake = fakeGateway();
  const { gateway, created, sent, sendFailures, stopped, git, github, worktree, inspected, gitReads, archived, archive, branches, archivedAgents, agentArchiveFailures, deletion, deletions, stacked, stacking, retargetFailures, retargets, closedByDelete, pulls, pullLookups } = fake;
  // A track that merges on its own holds only tasks created for a PR: its task adopts PR #42.
  const adopt = tracks.find(trackId)?.merges ? { pr: { number: 42, url: "https://github.com/o/r/pull/42", state: "open" as const }, branch: "task/playlist-import", base: "main", author: "app/dependabot" } : undefined;
  const task = store.createTask({ title: "Playlist import", description: "Import playlists", trackId, projectPath: "/repo", projectName: "repo", ...(adopt ? { adopt } : {}) });
  const advance = (ms: number) => void (offset += ms);
  return { pauses, store, writes, workflow, deploys, projectFile, runner, clock, advance, ghCli, gateway, task, created, sent, stopped, sendFailures, git, github, worktree, inspected, gitReads, archived, archive, branches, archivedAgents, agentArchiveFailures, deletion, deletions, stacked, stacking, retargetFailures, retargets, closedByDelete, pulls, pullLookups };
}

/** One approval step straight before Done, which no built-in track has any more. */
const oneStepTracks = trackSource<PromptedTrack>([
  ...BUILTIN_PROMPTED_TRACKS,
  { id: "small", name: "Small", description: "", workspace: "worktree", steps: [BACKLOG, { id: "build", name: "Build", exit: "approve", agent: true, prompt: "Make this change." }, DONE] },
]);

/**
 * A test-local track with the Review → Fix loop the Feature track used to have, so routing,
 * `continues` and the visit cap keep coverage. Its Review prompt shows every placeholder.
 */
const loopTracks = trackSource<PromptedTrack>([
  ...BUILTIN_PROMPTED_TRACKS,
  {
    id: "loop",
    name: "Loop",
    description: "Plan, build, review with a fix loop, test.",
    workspace: "worktree",
    steps: [
      BACKLOG,
      { id: "plan", name: "Plan", exit: "approve", agent: true, prompt: "Plan {task.title}" },
      { id: "build", name: "Build", exit: "auto", agent: true, prompt: "Build {task.title}\n\n## Approved plan\n\n{outcome.plan}" },
      {
        id: "review",
        name: "Review",
        exit: "auto",
        routes: { done: "test", issues: "fix" },
        agent: true,
        prompt: "Base: {task.base}\nPlan: {outcome.plan}\nBuild: {outcome.build}\nPrev: {prev.outcome}",
      },
      { id: "fix", name: "Fix", exit: "auto", routes: { done: "review" }, continues: "build", agent: true, prompt: "Fix it.\n\n## Review findings\n\n{prev.outcome}" },
      { id: "test", name: "Test", exit: "human", agent: false },
      DONE,
    ],
  },
]);

const completed = { kind: "completed" } as const;

test("starting from the backlog enters the first agent step with its prompt and outcome instructions", async () => {
  const { workflow, gateway, task, created, store } = setup();
  const result = await startSession(workflow, gateway, task.id);
  assert.equal(result.task.stepId, "define");
  assert.equal(created[0]!.stepId, "define");
  assert.match(created[0]!.prompt, /# FEAT-1 Playlist import/);
  assert.equal(created[0]!.title, "FEAT-1 · Playlist import · Define");
  assert.match(created[0]!.prompt, /report_outcome/);
  assert.deepEqual(created[0]!.agent, {}, "the session defaults apply");
  assert.equal(store.getTask(task.id).workspaceId, "wks_1");
  assert.equal(store.taskIdForDirectory("/worktrees/task"), task.id);
});

test("Create and start moves a Backlog task into its first step as you and starts its agent with the addition", async () => {
  const { workflow, gateway, task, created, store } = setup("quick");
  const result = await workflow.startFirstStep(gateway, task.id, { append: "Keep it small" });
  assert.equal(result.task.stepId, "build");
  assert.equal(result.step.name, "Build");
  assert.equal(result.error, null);
  assert.deepEqual(result.session, { agentId: created[0]!.agentId, workspaceId: "wks_1" });
  assert.ok(store.events(task.id).some((e) => e.summary === "Moved by you: Backlog → Build"));
  assert.equal(created[0]!.stepId, "build");
  assert.match(created[0]!.prompt, /# QUICK-1 Playlist import[\s\S]*Keep it small/);
});

test("Create and start that can't start the agent keeps the task, notes why and returns the error", async () => {
  const { workflow, gateway, task, store } = setup("quick");
  gateway.createAgent = async () => {
    throw new Error("provider offline");
  };
  const result = await workflow.startFirstStep(gateway, task.id);
  assert.equal(result.error, "provider offline");
  assert.equal(result.session, null);
  assert.equal(store.getTask(task.id).stepId, "build");
  assert.equal(store.events(task.id)[0]!.summary, "Couldn't start the Build agent: provider offline");
});

/** A Quick-track suggestion of the setup's task, reported by an ad-hoc session. */
function suggested(ctx: ReturnType<typeof setup>, trackId = "quick") {
  ctx.store.attachAgent({ taskId: ctx.task.id, agentId: "side", stepId: null, role: "adhoc", title: null, state: "working" });
  ctx.store.setOutcome("side", { kind: "done", message: "Built.", suggestions: [{ title: "Retry imports", description: "Retry a failed import once.", trackId }] });
  return ctx.store.suggestions(ctx.task.id)[0]!.id;
}

test("File and start files the suggestion and starts its task's first step", async () => {
  const ctx = setup();
  const id = suggested(ctx);
  const result = await ctx.workflow.fileSuggestionAndStart(ctx.gateway, id);
  assert.deepEqual([result.task.title, result.task.stepId, result.startError, result.startNote], ["Retry imports", "build", null, null]);
  assert.equal(ctx.created[0]!.stepId, "build");
  assert.deepEqual([ctx.store.suggestions(ctx.task.id)[0]!.state, ctx.store.suggestions(ctx.task.id)[0]!.filedTaskKey], ["filed", result.task.key]);
});

test("File and start whose agent can't start leaves the task filed and returns why", async () => {
  const ctx = setup();
  const id = suggested(ctx);
  ctx.gateway.createAgent = async () => {
    throw new Error("provider offline");
  };
  const result = await ctx.workflow.fileSuggestionAndStart(ctx.gateway, id);
  assert.equal(result.startError, "provider offline");
  assert.equal(ctx.store.suggestions(ctx.task.id)[0]!.state, "filed");
});

test("File and start on a suggestion already filed and started returns its task and says nothing changed", async () => {
  const ctx = setup();
  const id = suggested(ctx);
  const first = await ctx.workflow.fileSuggestionAndStart(ctx.gateway, id);
  const again = await ctx.workflow.fileSuggestionAndStart(ctx.gateway, id);
  assert.equal(again.task.id, first.task.id);
  assert.equal(again.startError, `${first.task.key} is in Build, not Backlog; nothing changed.`);
  assert.equal(ctx.created.length, 1, "no second agent");
});

test("Create and start refuses, changing nothing, a task past Backlog, an archived task or a first step without an agent", async () => {
  const { workflow, gateway, task, store, created } = setup("quick");
  store.moveTask(task.id, "review");
  const before = store.events(task.id).length;
  await assert.rejects(workflow.startFirstStep(gateway, task.id), { name: "StartRefusedError", message: "QUICK-1 is in Review, not Backlog; nothing changed." });
  const archived = store.createTask({ title: "Old", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  store.archiveTask(archived.id, "you");
  await assert.rejects(workflow.startFirstStep(gateway, archived.id), { name: "StartRefusedError", message: /QUICK-2 is archived/ });
  assert.equal(store.events(task.id).length, before);
  assert.equal(created.length, 0);
});

test("Create and start refuses a track whose first step has no agent", async () => {
  const tracks = trackSource<PromptedTrack>([
    ...BUILTIN_PROMPTED_TRACKS,
    { id: "decide", name: "Decide first", description: "", workspace: "main", steps: [BACKLOG, { id: "decide", name: "Decide", exit: "approve", agent: false }, DONE] },
  ]);
  const { workflow, gateway, task, store } = setup("decide", tracks);
  await assert.rejects(workflow.startFirstStep(gateway, task.id), { name: "StartRefusedError", message: "Decide first's first step, Decide, has no agent." });
  assert.equal(store.getTask(task.id).stepId, "backlog");
});

test("an optional command never skips an optional step or stops Create and start; the preview renders it", async () => {
  const tracks = trackSource<PromptedTrack>([
    ...BUILTIN_PROMPTED_TRACKS,
    { id: "check", name: "Check", description: "", workspace: "main", steps: [BACKLOG, { id: "check", name: "Check", exit: "auto", agent: true, optional: true, prompt: "Tests: {commands.test?}" }, DONE] },
  ]);
  const without = setup("check", tracks);
  await without.workflow.startFirstStep(without.gateway, without.task.id);
  assert.equal(without.store.getTask(without.task.id).stepId, "check");
  assert.match(without.created[0]!.prompt, /^Tests: \(none set\)/);
  const withTest = setup("check", tracks, { commands: { test: { command: "pytest" } } });
  assert.match(await withTest.workflow.previewPrompt(withTest.gateway, withTest.task.id, tracks.find("check")!, { stepId: "check" }), /^Tests: pytest/);
});

test("Create and start at a session's request says so on the timeline, linking to the session", async () => {
  const { workflow, gateway, task, store } = setup("quick");
  await workflow.startFirstStep(gateway, task.id, { startedBy: { title: "Debug imports", agentId: "s1" } });
  const events = store.events(task.id).reverse();
  const startedBy = events.findIndex((e) => e.summary === "Started by “Debug imports” at your request");
  assert.ok(startedBy >= 0);
  assert.deepEqual(events[startedBy]!.link, { kind: "agent", id: "s1", openable: true });
  assert.ok(startedBy < events.findIndex((e) => e.summary === "Moved by you: Backlog → Build"), "written before the start");
});

test("a step agent is told not to end its turn while its background work runs (BUG-115)", async () => {
  // Between turns Paseo reports the agent idle, which reads as "Agent finished, your turn".
  const { workflow, gateway, task, created } = setup();
  await startSession(workflow, gateway, task.id);
  assert.match(created[0]!.prompt, /Don't end your turn while work you started \(background commands, subagents\) is still running/);
  assert.match(created[0]!.prompt, /Ending a turn without a report hands the task to the developer/);
});

test("done in Define goes straight to Plan with the definition, without an approval gate", async () => {
  const { workflow, gateway, task, store, created } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec: merge playlists" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  const after = store.getTask(task.id);
  assert.equal(after.stepId, "plan");
  assert.equal(after.gate, null);
  assert.equal(created.at(-1)!.stepId, "plan");
});

test("a second report in the same turn replaces the first, and routes when the turn ends", async () => {
  const { workflow, gateway, task, store, created } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "question", message: "Which pager?" });
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec: merge playlists" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  assert.equal(store.getTask(task.id).stepId, "plan");
  assert.equal(created.at(-1)!.stepId, "plan");
  assert.deepEqual(store.events(task.id).filter((e) => e.kind === "outcome").map((e) => e.summary), ["Reported done: Spec: merge playlists"]);
});

test("a report re-sent with the same kind and no message keeps the turn's message and adds only the new suggestions", async () => {
  const { workflow, gateway, task, store, created } = setup();
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "done", message: "1. Parse files", suggestions: [{ title: "Retry imports", description: "Why.", trackId: null }] });
  workflow.reportOutcome(agentId, { kind: "done", message: "", suggestions: [{ title: "Tidy the logs", description: "Why.", trackId: null, distinct: true }] });
  assert.equal(store.agent(agentId)!.outcome!.message, "1. Parse files");
  assert.equal(store.latestOutcome(task.id)!.message, "1. Parse files");
  assert.deepEqual(store.suggestions(task.id).map((s) => s.title), ["Retry imports", "Tidy the logs"]);
  assert.deepEqual(store.events(task.id).filter((e) => e.kind === "outcome").map((e) => e.summary), ["Reported done: 1. Parse files (+2 suggested follow-ups)"]);
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  await workflow.approve(gateway, task.id);
  assert.match(created.at(-1)!.prompt, /## Approved plan\n\n1\. Parse files/);
});

test("a question report re-sent with no message keeps its questions", async () => {
  const { workflow, gateway, task, store } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  const questions = [{ text: "Which pager?", recommended: null, options: [] }];
  workflow.reportOutcome(agentId, { kind: "question", message: "One thing.", questions });
  workflow.reportOutcome(agentId, { kind: "question", message: "", suggestions: [{ title: "Retry imports", description: "Why.", trackId: null }] });
  assert.deepEqual(store.agent(agentId)!.outcome, { kind: "question", message: "One thing.", questions });
});

test("a report with no message is refused without a report of the same kind in this turn, and changes nothing", async () => {
  const { workflow, gateway, task, store } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  const blank = (kind: "done" | "issues") => () => workflow.reportOutcome(agentId, { kind, message: "", suggestions: [{ title: "Retry imports", description: "Why.", trackId: null }] });
  assert.throws(blank("done"), (err: Error) => err.name === "ReportRefusedError" && /Pass a message/.test(err.message));
  assert.equal(store.agent(agentId)!.outcome, null);
  workflow.reportOutcome(agentId, { kind: "done", message: "Built." });
  assert.throws(blank("issues"), /Pass a message/, "another kind is a new report");
  workflow.onTurnStarted(agentId, "t2");
  assert.throws(blank("done"), /Pass a message/, "the report is from an earlier turn");
  assert.deepEqual(store.suggestions(task.id), []);
  assert.equal(store.agent(agentId)!.reportAt !== null, true);
});

test("a step prompt carries the card's definition version under its description; the track editor's preview doesn't", async () => {
  const { workflow, gateway, task, store, created } = setup();
  store.updateTask(task.id, { description: "Parse files" });
  await workflow.move(gateway, task.id, "build", { stopRunning: true, runAutomation: false });
  await startSession(workflow, gateway, task.id);
  assert.match(created.at(-1)!.prompt, /Parse files\n\n\(Definition version 2\.\)/);
  const preview = await workflow.previewPrompt(gateway, task.id, builtinPromptedTracks.find("feature")!, { stepId: "build" }, true);
  assert.doesNotMatch(preview, /Definition version/);
});

test("done in an approve step holds the task at the gate with the reported result", async () => {
  const { workflow, gateway, task, store } = setup();
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec: merge playlists" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, "Wrapping up.");
  const after = store.getTask(task.id);
  assert.equal(after.stepId, "plan");
  assert.equal(after.gate, "approval");
  assert.equal(after.ball.reason, "Plan ready for approval");
  assert.equal(after.ball.message, "Spec: merge playlists");
});

test("a composer pick is for that session only: approving starts the next step's agent without it", async () => {
  const { workflow, gateway, task, store, created } = setup();
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(workflow, gateway, task.id, { provider: "codex" });
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  await workflow.approve(gateway, task.id);
  const after = store.getTask(task.id);
  assert.equal(after.stepId, "build");
  assert.equal(after.gate, null);
  assert.deepEqual(created[0]!.agent.pick, { provider: "codex" });
  assert.equal(created[1]!.stepId, "build");
  assert.equal(created[1]!.agent.pick, undefined);
});

test("done in an auto step advances and hands the outcome to the next prompt", async () => {
  const { workflow, gateway, task, store, created } = setup();
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const plan = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(plan.agentId, { kind: "done", message: "1. Parse files\n2. Store playlists" });
  await workflow.onTurnEnded(gateway, plan.agentId, "t1", completed, null);
  await workflow.approve(gateway, task.id);
  assert.equal(store.getTask(task.id).stepId, "build");
  assert.match(created.at(-1)!.prompt, /## Approved plan\n\n1\. Parse files/);

  const build = created.at(-1)!.agentId;
  workflow.reportOutcome(build, { kind: "done", message: "Implemented" });
  await workflow.onTurnEnded(gateway, build, "t2", completed, null);
  assert.equal(store.getTask(task.id).stepId, "review");
  assert.equal(created.at(-1)!.stepId, "review");
});

test("the text marker is the fallback when the tool wasn't called", async () => {
  const { workflow, gateway, task, store } = setup();
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(workflow, gateway, task.id);
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, "All set.\n[[outcome: done]] Spec text");
  assert.equal(store.getTask(task.id).gate, "approval");
  assert.equal(store.getTask(task.id).ball.message, "Spec text");
});

test("a question leaves the task in place asking me", async () => {
  const { workflow, gateway, task, store } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "question", message: "Merge or overwrite?" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  const after = store.getTask(task.id);
  assert.equal(after.stepId, "define");
  assert.equal(after.gate, null);
  assert.equal(after.ball.reason, "Agent asked a question");
});

test("a new turn without a report no longer reads as the previous turn's question, yet keeps the report", async () => {
  const { workflow, gateway, task, store } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "question", message: "Merge or overwrite?" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  workflow.onTurnStarted(agentId, "t2");
  await workflow.onTurnEnded(gateway, agentId, "t2", completed, "Thanks, noted.");
  assert.equal(store.getTask(task.id).ball.reason, "Agent finished, your turn");
  assert.equal(store.agent(agentId)?.outcome, null, "nothing reported this turn");
  assert.deepEqual(store.agent(agentId)?.report, { kind: "question", message: "Merge or overwrite?" });
});

test("a chat turn moves the session's state time but not when its report was made", async () => {
  const { workflow, gateway, task, store } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "question", message: "Merge or overwrite?" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  const reportAt = store.agent(agentId)?.reportAt;
  assert.ok(reportAt);
  workflow.onTurnStarted(agentId, "t2");
  await workflow.onTurnEnded(gateway, agentId, "t2", completed, "Thanks, noted.");
  const after = store.agent(agentId)!;
  assert.equal(after.reportAt, reportAt);
  assert.ok(after.stateAt > reportAt);
});

test("a chat turn with a step agent after it reported done keeps the report and doesn't move the task again", async () => {
  const ctx = await reachReview();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  ctx.workflow.onTurnStarted(build, "b2");
  await ctx.workflow.onTurnEnded(ctx.gateway, build, "b2", completed, "It parses the files first.");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build", "an old done doesn't route");
  assert.deepEqual(ctx.store.agent(build)?.report, { kind: "done", message: "Implemented" });
});

test("an outcome marker in the turn's last text counts as this turn's report", async () => {
  const ctx = await reachReview();
  const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  ctx.workflow.onTurnStarted(build, "b2");
  await ctx.workflow.onTurnEnded(ctx.gateway, build, "b2", completed, "Redone.\n[[outcome: done]] Implemented again");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.deepEqual(ctx.store.agent(build)?.report, { kind: "done", message: "Implemented again" });
});

test("pending questions show while the task waits on them, and go once you reply", async () => {
  const { workflow, gateway, task, store } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  const questions = [{ text: "Merge or overwrite?", recommended: "Merge", options: [] }, { text: "Keep duplicates?", recommended: null, options: [] }];
  workflow.reportOutcome(agentId, { kind: "question", message: "Two things:", questions });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, "1. Merge or overwrite?");
  assert.deepEqual(store.getTask(task.id).ball.questions, questions);
  workflow.onTurnStarted(agentId, "t2");
  assert.deepEqual(store.getTask(task.id).ball.questions, []);
});

test("ad-hoc agents never move the task", async () => {
  const { workflow, gateway, task, store } = setup();
  await startSession(workflow, gateway, task.id);
  store.attachAgent({ taskId: task.id, agentId: "side", stepId: null, role: "adhoc", title: null, state: "working" });
  workflow.reportOutcome("side", { kind: "done", message: "poked around" });
  await workflow.onTurnEnded(gateway, "side", "t1", completed, null);
  assert.equal(store.getTask(task.id).gate, null);
});

test("a replayed turn end doesn't advance twice", async () => {
  const { workflow, gateway, task, store } = setup("small", oneStepTracks);
  await workflow.move(gateway, task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "done", message: "Changed" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  await workflow.approve(gateway, task.id);
  assert.equal(store.getTask(task.id).stepId, "done");
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  assert.equal(store.getTask(task.id).gate, null);
});

test("request changes sends feedback to the step agent and lifts the gate", async () => {
  const { workflow, gateway, task, store, sent } = setup();
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  await workflow.requestChanges(gateway, task.id, "Also cover deletes");
  assert.deepEqual(sent, [{ agentId, text: "Also cover deletes" }]);
  assert.equal(store.getTask(task.id).gate, null);
  assert.equal(store.getTask(task.id).stepId, "plan");
});

test("reject sends the task back to the backlog", async () => {
  const { workflow, gateway, task, store } = setup();
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  await workflow.reject(gateway, task.id);
  assert.equal(store.getTask(task.id).stepId, "backlog");
});

test("approve without a pending gate is refused", async () => {
  const { workflow, gateway, task } = setup();
  await assert.rejects(workflow.approve(gateway, task.id), /isn't waiting for approval/);
});

test("a manual move into an agent step starts its agent and stops the one left behind", async () => {
  const { workflow, gateway, task, store, created, stopped } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: true });
  assert.deepEqual(stopped, [agentId]);
  assert.equal(created.at(-1)!.stepId, "plan");
  assert.equal(store.getTask(task.id).stepId, "plan");
});

test("a failing automation is noted on the timeline instead of failing the move", async () => {
  const { workflow, gateway, task, store } = setup();
  gateway.createAgent = async () => {
    throw new Error("provider offline");
  };
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: true });
  assert.equal(store.getTask(task.id).stepId, "plan");
  assert.match(store.events(task.id)[0]!.summary, /Couldn't start the Plan agent: provider offline/);
});

test("while the workflow creates an agent in a workspace, new agents there are its own", async () => {
  const { workflow, gateway, task } = setup();
  await startSession(workflow, gateway, task.id);
  let duringCreate: boolean | null = null;
  const create = gateway.createAgent;
  gateway.createAgent = async (input) => {
    duringCreate = workflow.isCreatingIn("wks_1");
    return create(input);
  };
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: true });
  assert.equal(duringCreate, true);
  assert.equal(workflow.isCreatingIn("wks_1"), false);
});

/** Builds a task up to Review: on the loop track unless another track is picked. */
async function reachReview(options: { trackId?: string; branch?: string | null; tracks?: TrackSource<PromptedTrack>; deploys?: false; deletesBranchAfterMerge?: () => Promise<boolean>; commands?: Commands } = {}) {
  const trackId = options.trackId ?? "loop";
  const ctx = setup(trackId, options.tracks ?? (trackId === "loop" ? loopTracks : builtinPromptedTracks), { deploys: options.deploys, deletesBranchAfterMerge: options.deletesBranchAfterMerge, commands: options.commands });
  if (options.branch !== undefined) ctx.git.branch = options.branch;
  const { workflow, gateway, task, created } = ctx;
  await workflow.move(gateway, task.id, "build", { stopRunning: true, runAutomation: true });
  const build = created.at(-1)!.agentId;
  workflow.reportOutcome(build, { kind: "done", message: "Implemented" });
  await workflow.onTurnEnded(gateway, build, "b1", completed, null);
  // A project with a test command runs Feature's Run tests first: it passes.
  if (ctx.store.getTask(task.id).stepId === "run-tests") {
    ctx.runner.finish(ctx.runner.last(), 0, "all passed\n");
    await workflow.reconcileDeploys(gateway);
  }
  return ctx;
}

/** Finishes the turn of whichever agent is working the task's current step. */
async function finish(ctx: Awaited<ReturnType<typeof reachReview>>, kind: "done" | "issues" | "question", message: string, turn: string) {
  const { stepId } = ctx.store.getTask(ctx.task.id);
  const agentId = ctx.store.agentsForTask(ctx.task.id).find((a) => a.stepId === stepId && a.role === "step" && a.state === "working")!.agentId;
  ctx.workflow.reportOutcome(agentId, { kind, message });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, turn, completed, null);
  await passMergesCleanly(ctx);
}

/** Lets Feature's Merges cleanly pass when it's running, as it does on a branch without conflicts. */
async function passMergesCleanly(ctx: Pick<ReturnType<typeof setup>, "runner" | "workflow" | "gateway">) {
  const run = ctx.runner.starts.find((s) => s.command === MERGES_CLEANLY_HOOK.command && ctx.runner.running(s.id));
  if (!run) return;
  ctx.runner.finish(run.id, 0, "Merges cleanly into origin/main.\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
}

/** A loop task whose Build agent has finished, moved to Fix without starting anything there. */
async function reachFix() {
  const ctx = await reachReview();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "fix", { stopRunning: true, runAutomation: false });
  return ctx;
}

test("a clean review skips Fix and goes to Tests & QA", async () => {
  const ctx = await reachReview();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  await finish(ctx, "done", "No problems", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Ready for you: Test");
});

test("review issues send the findings to the Build session, and Fix goes back to a fresh Review", async () => {
  const ctx = await reachReview();
  const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
  const agentsBefore = ctx.created.length;
  await finish(ctx, "issues", "1. Off-by-one in pager", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "fix");
  assert.equal(ctx.created.length, agentsBefore, "no new agent for Fix");
  assert.equal(ctx.sent.at(-1)!.agentId, build);
  assert.match(ctx.sent.at(-1)!.text, /## Review findings\n\n1\. Off-by-one in pager/);

  ctx.workflow.onTurnStarted(build, "f1-start");
  ctx.workflow.reportOutcome(build, { kind: "done", message: "Fixed pager" });
  await ctx.workflow.onTurnEnded(ctx.gateway, build, "f1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(ctx.created.at(-1)!.stepId, "review");
});

test("Fix falls back to a new agent when the Build session can't be continued", async () => {
  const ctx = await reachReview();
  const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
  ctx.sendFailures.add(build);
  await finish(ctx, "issues", "1. Off-by-one", "r1");
  assert.equal(ctx.created.at(-1)!.stepId, "fix");
  assert.match(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), /Couldn't continue the Build session/);
});

test("the review/fix loop stops after the visit cap and hands over", async () => {
  const ctx = await reachReview();
  for (let round = 1; round <= 2; round++) {
    await finish(ctx, "issues", `round ${round}`, `r${round}`);
    await finish(ctx, "done", "fixed", `f${round}`);
  }
  // Review and Fix have each run twice; one more round is allowed, a fourth Review is not.
  await finish(ctx, "issues", "round 3", "r3");
  await finish(ctx, "done", "fixed", "f3");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "fix");
  assert.match(ctx.store.events(ctx.task.id)[0]!.summary, /Stopped looping: Review has already run 3 times/);
  assert.equal(ctx.store.getTask(ctx.task.id).ball.state, "needs_me");
});

test("a question is never routed, even from a step with routes", async () => {
  const ctx = await reachReview();
  const agentId = ctx.created.at(-1)!.agentId;
  ctx.workflow.reportOutcome(agentId, { kind: "question", message: "Is the pager in scope?" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "q1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
});

test("finishing a human step moves the task on", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  await finish(ctx, "done", "No problems", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "deploy");
  await finishDeploy(ctx);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
  await assert.rejects(ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id), /isn't a step you complete yourself/);
});

test("a picked mode goes to the new agent; automatic starts leave it to the gateway's default", async () => {
  const { workflow, gateway, task, created } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id, { mode: "plan" });
  assert.deepEqual(created[0]!.agent.pick, { mode: "plan" });
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  assert.equal(created[1]!.stepId, "plan");
  assert.equal(created[1]!.agent.pick, undefined, "the pick isn't remembered");
});

test("a composer pick of provider/model reaches the gateway as a provider and a model", async () => {
  const { workflow, gateway, task, created } = setup();
  await startSession(workflow, gateway, task.id, { provider: "codex/gpt-5", mode: "full", thinking: "low" });
  assert.deepEqual(created[0]!.agent.pick, { provider: "codex", model: "gpt-5", mode: "full", effort: "low" });
});

/** Loop's track with Plan set to a cheaper Codex model, and the rest left to the session defaults. */
const tunedTracks = trackSource<PromptedTrack>(
  loopTracks.list().map((t) => (t.id !== "loop" ? t : { ...t, steps: t.steps.map((c) => (c.id === "plan" ? { ...c, agentSettings: { provider: "codex", model: "gpt-5-mini" } } : c)) })),
);

test("a step's own agent settings go with every start of it, beside a composer pick", async () => {
  const { workflow, gateway, task, created } = setup("loop", tunedTracks);
  assert.deepEqual(workflow.composerLevels(task.id), [{ from: "own", settings: { provider: "codex", model: "gpt-5-mini" } }], "from Backlog, the first agent step's, for the composer's defaults");
  const { agentId } = await startSession(workflow, gateway, task.id);
  assert.deepEqual(created[0]!.agent, { own: { provider: "codex", model: "gpt-5-mini" } });
  await startSession(workflow, gateway, task.id, { provider: "claude" });
  assert.deepEqual(created[1]!.agent, { pick: { provider: "claude" }, own: { provider: "codex", model: "gpt-5-mini" } });
  workflow.reportOutcome(agentId, { kind: "done", message: "Plan" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  await workflow.approve(gateway, task.id);
  assert.equal(created.at(-1)!.stepId, "build");
  assert.deepEqual(created.at(-1)!.agent, {}, "Build has none of its own");
  assert.deepEqual(workflow.composerLevels(task.id), []);
});

test("picking a mode on a continuing step starts a fresh agent", async () => {
  const ctx = await reachReview();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "fix", { stopRunning: true, runAutomation: false });
  const sentBefore = ctx.sent.length;
  await startSession(ctx.workflow, ctx.gateway, ctx.task.id, { mode: "acceptEdits" });
  assert.equal(ctx.sent.length, sentBefore, "the Build session isn't continued");
  assert.equal(ctx.created.at(-1)!.stepId, "fix");
  assert.deepEqual(ctx.created.at(-1)!.agent.pick, { mode: "acceptEdits" });
});

test("a picked effort goes to the new agent and isn't remembered for the next step", async () => {
  const { workflow, gateway, task, created } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id, { thinking: "high" });
  assert.deepEqual(created[0]!.agent.pick, { effort: "high" });
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  assert.equal(created[1]!.stepId, "plan");
  assert.equal(created[1]!.agent.pick, undefined);
});

test("picking an effort on a continuing step starts a fresh agent", async () => {
  const ctx = await reachReview();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "fix", { stopRunning: true, runAutomation: false });
  const sentBefore = ctx.sent.length;
  await startSession(ctx.workflow, ctx.gateway, ctx.task.id, { thinking: "high" });
  assert.equal(ctx.sent.length, sentBefore, "the Build session isn't continued");
  assert.equal(ctx.created.at(-1)!.stepId, "fix");
  assert.deepEqual(ctx.created.at(-1)!.agent.pick, { effort: "high" });
});

test("a note from the gateway (e.g. a dropped default mode) lands on the task timeline", async () => {
  const { workflow, gateway, task, store } = setup();
  const create = gateway.createAgent;
  gateway.createAgent = async (input) => ({ ...(await create(input)), note: `The default mode "yolo" isn't offered by claude any more; started in its own default.` });
  await startSession(workflow, gateway, task.id);
  assert.match(store.events(task.id).map((e) => e.summary).join("\n"), /default mode "yolo" isn't offered/);
});

test("{outcome.plan} and {outcome.build} survive a Review → Fix loop", async () => {
  const ctx = setup("loop", loopTracks);
  const { workflow, gateway, task, store, created } = ctx;
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const plan = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(plan.agentId, { kind: "done", message: "1. Parse files" });
  await workflow.onTurnEnded(gateway, plan.agentId, "p1", completed, null);
  await workflow.approve(gateway, task.id);
  await finish(ctx, "done", "Implemented", "b1");
  assert.equal(store.getTask(task.id).stepId, "review");
  assert.match(created.at(-1)!.prompt, /Plan: 1\. Parse files\nBuild: Implemented/);

  const agentsBefore = created.length;
  await finish(ctx, "issues", "1. Off-by-one in pager", "r1");
  assert.equal(store.getTask(task.id).stepId, "fix");
  assert.equal(created.length, agentsBefore, "Fix continues Build");
  await finish(ctx, "done", "Fixed pager", "f1");
  assert.equal(store.getTask(task.id).stepId, "review");
  assert.equal(created.length, agentsBefore + 1);
  const review = created.at(-1)!.prompt;
  assert.match(review, /Plan: 1\. Parse files/);
  assert.match(review, /Build: Implemented/);
  assert.match(review, /Prev: Fixed pager/);
});


test("added text goes to a continued session with the step's prompt", async () => {
  const { workflow, gateway, task, created, sent } = await reachFix();
  const agentsBefore = created.length;
  await startSession(workflow, gateway, task.id, { append: "Only the pager" });
  assert.equal(created.length, agentsBefore, "Fix continues Build");
  assert.equal(sent.at(-1)!.agentId, created.find((c) => c.stepId === "build")!.agentId);
  assert.match(sent.at(-1)!.text, /Fix it\.[\s\S]*\n\nOnly the pager[\s\S]*report_outcome/);
});

test("added text is noted on the timeline by its first line, for a fresh agent and a continued one", async () => {
  const fresh = setup();
  await startSession(fresh.workflow, fresh.gateway, fresh.task.id, { append: "Focus on the server\nand skip the docs" });
  const freshNotes = fresh.store.events(fresh.task.id).map((e) => e.summary);
  assert.ok(freshNotes.includes("Added to the prompt: Focus on the server"), freshNotes.join("\n"));

  const fix = await reachFix();
  await startSession(fix.workflow, fix.gateway, fix.task.id, { append: "Only the pager" });
  const fixNotes = fix.store.events(fix.task.id).map((e) => e.summary);
  assert.ok(fixNotes.includes("Added to the prompt: Only the pager"), fixNotes.join("\n"));
});

test("a session that fails to start notes no added text", async () => {
  const { store, workflow, gateway, task } = setup();
  gateway.createAgent = async () => {
    throw new Error("provider offline");
  };
  await assert.rejects(startSession(workflow, gateway, task.id, { append: "Focus on the server" }), /provider offline/);
  assert.ok(!store.events(task.id).some((e) => e.summary.startsWith("Added to the prompt")));
});

test("{task.base} renders the branch the worktree branched off", async () => {
  const ctx = await reachReview({ branch: "release/2" });
  assert.equal(ctx.created[0]!.base, "release/2");
  assert.equal(ctx.created.at(-1)!.base, undefined, "later agents join the existing workspace");
  assert.match(ctx.created.at(-1)!.prompt, /Base: release\/2/);
  assert.equal(ctx.git.reads, 1);
});

test("missing values render their placeholders", async () => {
  const ctx = await reachReview({ branch: null });
  assert.equal(ctx.created[0]!.base, undefined);
  const review = ctx.created.at(-1)!.prompt;
  assert.match(review, /Base: \(unknown base branch\)/);
  assert.match(review, /Plan: \(the Plan step hasn't reported done yet\)/);
});

test("main-checkout tracks don't read a base branch", async () => {
  const { workflow, gateway, task, created, git } = setup("research");
  await startSession(workflow, gateway, task.id);
  assert.equal(git.reads, 0);
  assert.equal(created[0]!.base, undefined);
});

test("a Feature review that converges goes straight to Tests & QA; reported issues send the task back to Build's session", async () => {
  const clean = await reachReview({ trackId: "feature" });
  await finish(clean, "done", "PR ready for testing", "r1");
  assert.equal(clean.store.getTask(clean.task.id).stepId, "test");

  const back = await reachReview({ trackId: "feature" });
  const build = back.created.find((c) => c.stepId === "build")!.agentId;
  const agentsBefore = back.created.length;
  await finish(back, "issues", "Main moved: the pager API is gone\nRebuild the pager on the cursor API.", "r1");
  assert.equal(back.store.getTask(back.task.id).stepId, "build");
  assert.equal(back.created.length, agentsBefore, "no new agent");
  assert.equal(back.sent.at(-1)!.agentId, build);
  assert.match(back.sent.at(-1)!.text, /## Sent back from Review[\s\S]*Rebuild the pager on the cursor API/);
});

test("each session's footer lists its own routes: fresh, sent back, after Skip Review, and a hook's none", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  const build = ctx.created.find((c) => c.stepId === "build")!;
  assert.match(build.prompt, /Where each outcome sends the task: done → Run tests; question, blocked and issues → stay here for the developer\.$/);
  assert.match(ctx.created.at(-1)!.prompt, /Where each outcome sends the task: done → QA; issues → back to Build; question and blocked → stay here for the developer\.$/);
  await finish(ctx, "issues", "Rebuild the pager", "r1");
  const back = ctx.sent.at(-1)!.text;
  assert.match(back, /Where each outcome sends the task: done → Run tests;/);
  assert.doesNotMatch(back, /too big|new review/);
});

test("a Review turn that asked a question, then reports issues, sends the task back; the old question doesn't route", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  const review = ctx.created.at(-1)!.agentId;
  ctx.workflow.reportOutcome(review, { kind: "question", message: "Rebuild on the cursor API, or keep the pager?" });
  await ctx.workflow.onTurnEnded(ctx.gateway, review, "q1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Agent asked a question");

  ctx.workflow.onTurnStarted(review, "q2-start");
  ctx.workflow.reportOutcome(review, { kind: "issues", message: "Developer chose the cursor API: send back to Build" });
  await ctx.workflow.onTurnEnded(ctx.gateway, review, "q2", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Sent back from Review: Developer chose the cursor API: send back to Build"));
});

test("Build gets the whole plan Plan re-reported after change requests", async () => {
  const { workflow, gateway, task, created } = setup();
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const plan = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(plan.agentId, { kind: "done", message: "1. Parse files" });
  await workflow.onTurnEnded(gateway, plan.agentId, "p1", completed, null);
  await workflow.requestChanges(gateway, task.id, "Also store playlists");
  workflow.onTurnStarted(plan.agentId, "p2-start");
  workflow.reportOutcome(plan.agentId, { kind: "done", message: "1. Parse files\n2. Store playlists" });
  await workflow.onTurnEnded(gateway, plan.agentId, "p2", completed, null);
  await workflow.approve(gateway, task.id);
  assert.equal(created.at(-1)!.stepId, "build");
  assert.match(created.at(-1)!.prompt, /## Approved plan\n\n1\. Parse files\n2\. Store playlists\n/);
});

test("Review's prompt names the base branch, carries Build's report and the project's checks", async () => {
  const ctx = await reachReview({ trackId: "feature", branch: "release/2" });
  const review = ctx.created.at(-1)!;
  assert.equal(review.stepId, "review");
  assert.match(review.prompt, /^Build reported:\n\nImplemented[\s\S]*The PR should target `release\/2`\./);
  assert.ok(review.prompt.includes("- Tests: (none set)\n- Lint: (none set)"), "the project's checks, rendered");
});

test("every Feature agent prompt starts from the card and invokes no skills", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "define", { stopRunning: true, runAutomation: true });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "plan", { stopRunning: true, runAutomation: true });
  const steps = new Map(ctx.created.map((c) => [c.stepId, c.prompt]));
  assert.deepEqual([...steps.keys()].sort(), ["build", "define", "plan", "review"]);
  for (const [stepId, prompt] of steps) {
    assert.match(prompt, /# FEAT-1 Playlist import\n\nImport playlists/, stepId);
    assert.doesNotMatch(prompt, /\/(grilling|grill-with-docs|domain-modeling|to-prd|to-issues|tdd|pr-review-until-converged)\b|Skill tool/, stepId);
  }
});

test("prompts point at attached files by absolute path and list them, override or not", async () => {
  const { store, gateway, task, created } = setup();
  const files = [{ name: "shot.png", path: "/data/attachments/t/shot.png" }];
  const workflow = new Workflow(store, builtinPromptedTracks, () => files);
  store.updateTask(task.id, { description: "Looks like ![s](attachment:shot.png)" });
  await startSession(workflow, gateway, task.id);
  assert.match(created[0]!.prompt, /Looks like !\[s\]\(\/data\/attachments\/t\/shot\.png\)/);
  assert.match(created[0]!.prompt, /## Attached files[\s\S]*- shot\.png: \/data\/attachments\/t\/shot\.png[\s\S]*report_outcome/);
  assert.match(created[0]!.prompt, /Attach files with the `attach_file` tool/);
  assert.doesNotMatch(created[0]!.prompt, /can't add attachments/);
  await startSession(workflow, gateway, task.id, { prompt: "Just look", provider: "codex" });
  assert.match(created[1]!.prompt, /^Just look\n\n## Attached files/);
});

test("added text follows the step's prompt and comes before the attached files and outcome instructions", async () => {
  const { store, gateway, task, created } = setup();
  const files = [{ name: "shot.png", path: "/data/attachments/t/shot.png" }];
  const workflow = new Workflow(store, builtinPromptedTracks, () => files);
  await startSession(workflow, gateway, task.id, { append: "Focus on the server" });
  assert.match(created[0]!.prompt, /# FEAT-1 Playlist import[\s\S]*\n\nFocus on the server\n\n## Attached files[\s\S]*report_outcome/);
  assert.equal(created[0]!.prompt.split("Focus on the server").length, 2);
});

test("added text follows a replaced prompt too", async () => {
  const { store, gateway, task, created } = setup();
  const files = [{ name: "shot.png", path: "/data/attachments/t/shot.png" }];
  const workflow = new Workflow(store, builtinPromptedTracks, () => files);
  await startSession(workflow, gateway, task.id, { prompt: "Just look", append: "Focus" });
  assert.match(created[0]!.prompt, /^Just look\n\nFocus\n\n## Attached files/);
});

test("in a step with no agent step, added text is the whole prompt", async () => {
  const { store, workflow, gateway, task, created } = setup("research");
  store.moveTask(task.id, "decide");
  await startSession(workflow, gateway, task.id, { append: "Check the pager" });
  assert.match(created[0]!.prompt, /^Check the pager\n/);
});

test("a blank addition leaves the prompt as it was", async () => {
  const { workflow, gateway, task, created } = setup();
  await startSession(workflow, gateway, task.id);
  await startSession(workflow, gateway, task.id, { append: "  \n " });
  assert.equal(created[1]!.prompt, created[0]!.prompt);
});

/** Starts a Bug fix task from the backlog and returns the Diagnose agent. */
async function startDiagnose(branch = "main") {
  const ctx = setup("bugfix");
  ctx.git.branch = branch;
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  return { ...ctx, diagnose: agentId };
}

test("a Bug fix task starts in Diagnose, which waits for approval and keeps its questions", async () => {
  const ctx = await startDiagnose();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "diagnose");
  assert.equal(ctx.created[0]!.stepId, "diagnose");
  assert.match(ctx.created[0]!.prompt, /# BUG-1 Playlist import\n\nImport playlists/);
  assert.match(ctx.created[0]!.prompt, /report_outcome/);

  ctx.workflow.reportOutcome(ctx.diagnose, { kind: "question", message: "Can't reproduce: which playlist file fails?" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.diagnose, "d1", completed, null);
  let after = ctx.store.getTask(ctx.task.id);
  assert.equal(after.stepId, "diagnose");
  assert.equal(after.ball.state, "needs_me");

  ctx.workflow.onTurnStarted(ctx.diagnose, "d2-start");
  ctx.workflow.reportOutcome(ctx.diagnose, { kind: "done", message: "Root cause: BOM in the header" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.diagnose, "d2", completed, null);
  after = ctx.store.getTask(ctx.task.id);
  assert.equal(after.stepId, "diagnose");
  assert.equal(after.gate, "approval");
  assert.equal(after.ball.reason, "Diagnose ready for approval");
});

/** Has Diagnose report done with `report` and approves it, moving the task to Fix. */
async function approveDiagnosis(ctx: Awaited<ReturnType<typeof startDiagnose>>, report: string) {
  ctx.workflow.reportOutcome(ctx.diagnose, { kind: "done", message: report });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.diagnose, "d1", completed, null);
  await ctx.workflow.approve(ctx.gateway, ctx.task.id);
}

test("approving Diagnose continues its session as Fix with the approved diagnosis", async () => {
  const ctx = await startDiagnose();
  await approveDiagnosis(ctx, "Root cause: BOM in the header");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "fix");
  assert.equal(ctx.created.length, 1, "no new agent for Fix");
  assert.equal(ctx.sent.at(-1)!.agentId, ctx.diagnose);
  assert.match(ctx.sent.at(-1)!.text, /## Approved diagnosis\n\nRoot cause: BOM in the header/);
  assert.match(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), /Diagnose session continues as Fix/);

  ctx.workflow.onTurnStarted(ctx.diagnose, "f1-start");
  ctx.workflow.reportOutcome(ctx.diagnose, { kind: "question", message: "The BOM isn't it: the parser drops CRLF lines" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.diagnose, "f1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "fix");
  assert.equal(ctx.store.getTask(ctx.task.id).ball.state, "needs_me");
});

test("Fix gets the whole diagnosis Diagnose re-reported after change requests", async () => {
  const ctx = await startDiagnose();
  ctx.workflow.reportOutcome(ctx.diagnose, { kind: "done", message: "1. BOM in the header" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.diagnose, "d1", completed, null);
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Rule out the CRLF theory first");
  ctx.workflow.onTurnStarted(ctx.diagnose, "d2-start");
  ctx.workflow.reportOutcome(ctx.diagnose, { kind: "done", message: "1. CRLF ruled out\n2. BOM in the header" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.diagnose, "d2", completed, null);
  await ctx.workflow.approve(ctx.gateway, ctx.task.id);
  assert.match(ctx.sent.at(-1)!.text, /## Approved diagnosis\n\n1\. CRLF ruled out\n2\. BOM in the header/);
});

test("Fix falls back to a new agent with the same diagnosis when the Diagnose session can't be continued", async () => {
  const ctx = await startDiagnose();
  ctx.sendFailures.add(ctx.diagnose);
  await approveDiagnosis(ctx, "Root cause: BOM in the header");
  const fix = ctx.created.at(-1)!;
  assert.equal(fix.stepId, "fix");
  assert.notEqual(fix.agentId, ctx.diagnose);
  assert.match(fix.prompt, /## Approved diagnosis\n\nRoot cause: BOM in the header/);
  assert.match(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), /Couldn't continue the Diagnose session/);
});

/** Takes a Bug fix task through Diagnose and Fix to Review. */
async function reachBugfixReview() {
  const ctx = await startDiagnose("release/2");
  await approveDiagnosis(ctx, "Root cause: BOM in the header");
  ctx.workflow.onTurnStarted(ctx.diagnose, "f1-start");
  ctx.workflow.reportOutcome(ctx.diagnose, { kind: "done", message: "PR #7: strip the BOM" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.diagnose, "f1", completed, null);
  return ctx;
}

test("the Bug fix Review quotes Fix's report, not Build's, and the project's checks", async () => {
  const ctx = await reachBugfixReview();
  const review = ctx.created.at(-1)!;
  assert.equal(review.stepId, "review");
  assert.match(review.prompt, /^Fix reported:\n\nPR #7: strip the BOM[\s\S]*The PR should target `release\/2`\./);
  assert.match(review.prompt, /<steps, from the report of the step that opened the PR/);
  assert.doesNotMatch(review.prompt, /Build reported|Build's report/);
  assert.ok(review.prompt.includes("- Tests: (none set)\n- Lint: (none set)"), "the project's checks, rendered");
});

test("a Bug fix review sends issues back to the Diagnose/Fix session, then converges to Tests & QA, and Tests & QA and Deploy finish the task", async () => {
  const ctx = await reachBugfixReview();
  const agentsBefore = ctx.created.length;
  await finish(ctx, "issues", "The BOM fix breaks UTF-16 files\nHandle the encoding before stripping.", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "fix");
  assert.equal(ctx.created.length, agentsBefore, "no new agent");
  assert.equal(ctx.sent.at(-1)!.agentId, ctx.diagnose);
  assert.match(ctx.sent.at(-1)!.text, /## Sent back from Review[\s\S]*Handle the encoding before stripping/);

  await finish(ctx, "done", "Handled UTF-16", "f2");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  await finish(ctx, "done", "Converged", "r2");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "deploy");
  await finishDeploy(ctx);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
});

test("every Bug fix agent prompt starts from the card and invokes no skills", async () => {
  const ctx = await startDiagnose();
  ctx.sendFailures.add(ctx.diagnose);
  await approveDiagnosis(ctx, "Root cause: BOM in the header");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: true });
  const steps = new Map(ctx.created.map((c) => [c.stepId, c.prompt]));
  assert.deepEqual([...steps.keys()].sort(), ["diagnose", "fix", "review"]);
  for (const [stepId, prompt] of steps) {
    assert.match(prompt, /# BUG-1 Playlist import\n\nImport playlists/, stepId);
    assert.doesNotMatch(prompt, /\/(diagnosing-bugs|tdd|pr-review-until-converged|improve-codebase-architecture)\b|Skill tool|hitl-loop/, stepId);
  }
});

// --- the task's PR ---

const PR_URL = "https://github.com/o/r/pull/42";
const found = (state: "draft" | "open" | "merged" | "closed", number = 42): PrLookup => ({
  kind: "found",
  pr: { number, url: `https://github.com/o/r/pull/${number}`, state },
  size: { files: 17, additions: 446, deletions: 69 },
  checks: [],
  conflicts: false,
  base: "main",
});

test("a Build turn end looks up the task's PR in its worktree and records it on the card and timeline", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  ctx.github.result = found("draft");
  await finish(ctx, "question", "1. Off-by-one", "r1");
  assert.deepEqual(ctx.github.lookups.at(-1), "/worktrees/task");
  assert.deepEqual(ctx.store.getTask(ctx.task.id).pr, { number: 42, url: PR_URL, state: "draft" });
  const event = ctx.store.events(ctx.task.id).find((e) => e.kind === "pr")!;
  assert.equal(event.summary, "PR #42 opened (draft)");
  assert.deepEqual(event.link, { kind: "url", id: PR_URL, openable: true });
});

test("each PR state change adds one event; a lookup that changes nothing adds none", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  const review = ctx.created.at(-1)!.agentId;
  ctx.github.result = found("draft");
  await finish(ctx, "question", "1. Off-by-one", "r1");
  ctx.workflow.onTurnStarted(review, "r2-start");
  await finish(ctx, "question", "1. Still off", "r2");
  ctx.github.result = found("open");
  ctx.workflow.onTurnStarted(review, "r3-start");
  await finish(ctx, "done", "Converged", "r3");
  const prEvents = ctx.store.events(ctx.task.id).filter((e) => e.kind === "pr").map((e) => e.summary);
  assert.deepEqual(prEvents, ["PR #42 marked ready", "PR #42 opened (draft)"]);
  assert.equal(ctx.store.getTask(ctx.task.id).pr?.state, "open");
});

test("a newer PR on the task's branch replaces the closed one", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  const review = ctx.created.at(-1)!.agentId;
  ctx.github.result = found("closed");
  await finish(ctx, "question", "1. Off-by-one", "r1");
  ctx.github.result = found("draft", 43);
  ctx.workflow.onTurnStarted(review, "r2-start");
  await finish(ctx, "question", "1. Still off", "r2");
  assert.equal(ctx.store.getTask(ctx.task.id).pr?.number, 43);
  assert.equal(ctx.store.events(ctx.task.id).find((e) => e.kind === "pr")!.summary, "PR #43 opened (draft)");
});

test("failed and stopped step turns look the PR up too; ad-hoc sessions don't", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  const review = ctx.created.at(-1)!.agentId;
  const before = ctx.github.lookups.length;
  await ctx.workflow.onTurnEnded(ctx.gateway, review, "r1", { kind: "failed", error: { message: "crashed" } }, null);
  ctx.workflow.onTurnStarted(review, "r2-start");
  await ctx.workflow.onTurnEnded(ctx.gateway, review, "r2", { kind: "canceled" }, null);
  assert.equal(ctx.github.lookups.length, before + 2);

  ctx.store.attachAgent({ taskId: ctx.task.id, agentId: "side", stepId: null, role: "adhoc", title: null, state: "working" });
  await ctx.workflow.onTurnEnded(ctx.gateway, "side", "s1", completed, null);
  assert.equal(ctx.github.lookups.length, before + 2);
});

test("tasks on the main checkout have no PR to look up", async () => {
  const { workflow, gateway, task, github } = setup("research");
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "done", message: "Use SQLite" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  assert.deepEqual(github.lookups, []);
});

test("a lookup that throws or hangs up never stops the task from moving on", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  ctx.github.result = async () => {
    throw new Error("network down");
  };
  await finish(ctx, "done", "Converged", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  assert.equal(ctx.store.getTask(ctx.task.id).pr, null);
});

/** A Feature task whose Build agent has created its worktree. */
async function startedInWorktree() {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  return ctx;
}

test("gh missing or signed out sets one board notice, cleared by the next lookup that reaches GitHub", async () => {
  const ctx = await startedInWorktree();
  ctx.github.result = { kind: "unavailable", reason: "gh isn't signed in." };
  const refused = await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.equal(refused.error, "gh isn't signed in.");
  assert.equal(ctx.store.prNotice(), "gh isn't signed in.");

  ctx.github.result = { kind: "none" };
  assert.equal((await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id)).error, null);
  assert.equal(ctx.store.prNotice(), null);

  ctx.github.result = { kind: "unavailable", reason: "gh wasn't found." };
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  ctx.github.result = found("draft");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.prNotice(), null);
});

test("a failed lookup keeps the last known PR and says why", async () => {
  const ctx = await startedInWorktree();
  ctx.github.result = found("open");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  ctx.github.result = { kind: "failed", error: "timed out after 10 s" };
  const result = await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.equal(result.error, "timed out after 10 s");
  assert.deepEqual(result.task.pr, { number: 42, url: PR_URL, state: "open" });
  assert.equal(ctx.store.prNotice(), null, "one task's failure isn't a board notice");
});

test("finding no PR never clears a known one", async () => {
  const ctx = await startedInWorktree();
  ctx.github.result = found("merged");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  ctx.github.result = { kind: "none" };
  const result = await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.equal(result.error, null);
  assert.equal(result.task.pr?.state, "merged");
});

test("a lookup stores the PR's size, and a size-only change leaves the task's activity alone", async () => {
  const ctx = await startedInWorktree();
  ctx.github.result = found("open");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  const before = ctx.store.getTask(ctx.task.id);
  assert.deepEqual(before.prSize, { files: 17, additions: 446, deletions: 69 });
  const events = ctx.store.events(ctx.task.id).length;

  ctx.github.result = { ...(found("open") as Extract<PrLookup, { kind: "found" }>), size: { files: 18, additions: 500, deletions: 70 } };
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  const after = ctx.store.getTask(ctx.task.id);
  assert.deepEqual(after.prSize, { files: 18, additions: 500, deletions: 70 });
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(ctx.store.events(ctx.task.id).length, events);
});

test("a PR state change moves the task's activity and adds its event, and keeps counting whatever else changed", async () => {
  const ctx = await startedInWorktree();
  ctx.github.result = found("draft");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  const before = ctx.store.getTask(ctx.task.id);
  const events = ctx.store.events(ctx.task.id).length;
  ctx.github.result = found("open");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.notEqual(ctx.store.getTask(ctx.task.id).updatedAt, before.updatedAt);
  assert.equal(ctx.store.events(ctx.task.id).length, events + 1);
});

test("recording only the PR's state keeps the last known size", async () => {
  const ctx = await startedInWorktree();
  ctx.github.result = found("open");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "merged" }, "Merged PR #42 (merge)");
  assert.deepEqual(ctx.store.getTask(ctx.task.id).prSize, { files: 17, additions: 446, deletions: 69 });
});

test("a stale lookup of a merged PR writes nothing, its size included", async () => {
  const ctx = await startedInWorktree();
  ctx.github.result = found("open");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "merged" });
  ctx.github.result = { ...(found("open") as Extract<PrLookup, { kind: "found" }>), size: { files: 1, additions: 1, deletions: 1 } };
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.pr?.state, "merged");
  assert.deepEqual(task.prSize, { files: 17, additions: 446, deletions: 69 });
});

test("a refresh during a lookup queues one more lookup after it, which later refreshes join", async () => {
  const ctx = await startedInWorktree();
  const before = ctx.github.lookups.length;
  let answer!: (lookup: PrLookup) => void;
  ctx.github.result = () => new Promise<PrLookup>((resolve) => (answer = resolve));
  const first = ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  // The PR is opened while the first lookup is in flight: the next lookup must see it.
  const second = ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  const third = ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.equal(second, third);
  await Promise.resolve();
  assert.equal(ctx.github.lookups.length, before + 1, "the queued lookup waits for the running one");
  ctx.github.result = found("draft");
  answer({ kind: "none" });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(ctx.github.lookups.length, before + 2);
  assert.equal(a.task.pr, null);
  assert.equal(b.task.pr?.number, 42);

  ctx.github.result = found("open");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.equal(ctx.github.lookups.length, before + 3, "a later refresh looks again");
});

test("a merged PR only updates the chip and timeline: nothing moves, stops or asks you", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  ctx.github.result = found("merged");
  await finish(ctx, "done", "Converged", "r1");
  let after = ctx.store.getTask(ctx.task.id);
  assert.equal(after.stepId, "test");
  assert.equal(after.gate, null);
  assert.equal(after.ball.reason, "Ready for you: Tests & QA");
  assert.equal(after.pr?.state, "merged");
  assert.deepEqual(ctx.stopped, []);

  // Seen from Review, before the turn's routing moved the task: the same.
  const early = await reachReview({ trackId: "feature" });
  early.github.result = found("merged");
  await finish(early, "question", "1. Off-by-one", "r1");
  after = early.store.getTask(early.task.id);
  assert.equal(after.stepId, "review");
  assert.equal(after.ball.reason, "Agent asked a question");
  assert.ok(early.store.agentsForTask(early.task.id).every((a) => a.state !== "archived"));
});

// --- Request changes from a human step ---

/** Takes a Feature task through Build and Review to Test. */
/** Builds a Feature task up to Tests & QA. With `qa`, the project has a qa command, and QA records on the way. */
async function reachTest(options: { trackId?: string; deploys?: false; deletesBranchAfterMerge?: () => Promise<boolean>; qa?: boolean; commands?: Commands } = {}) {
  const ctx = await reachReview({ trackId: options.trackId ?? "feature", branch: "release/2", deploys: options.deploys, deletesBranchAfterMerge: options.deletesBranchAfterMerge, ...(options.qa ? { commands: QA_COMMANDS } : options.commands ? { commands: options.commands } : {}) });
  await finish(ctx, "done", "Converged", "r1");
  if (options.qa) await finish(ctx, "done", "Video and steps", "q1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  return { ...ctx, build: ctx.created.find((c) => c.stepId === "build")!.agentId };
}

test("Request changes on a task whose workspace was cleaned up starts Build on the task's branch, not the project's current one", async () => {
  const ctx = await reachTest();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", { stopRunning: true, runAutomation: true });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: true, runAutomation: false });
  assert.equal(ctx.store.getTask(ctx.task.id).workspaceId, null);
  ctx.git.branch = "release/9";
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  const fresh = ctx.created.at(-1)!;
  assert.deepEqual([fresh.stepId, fresh.checkoutBranch, fresh.base], ["build", "task/playlist-import", undefined]);
  assert.match(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), /Workspace re-created on task\/playlist-import/);
});

test("Request changes from Tests & QA sends your feedback to Build's session and moves the task back to Build", async () => {
  const ctx = await reachTest();
  const agentsBefore = ctx.created.length;
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page\nRepro: 21 items");
  assert.equal(ctx.created.length, agentsBefore, "no new agent");
  const sent = ctx.sent.at(-1)!;
  assert.equal(sent.agentId, ctx.build);
  assert.match(sent.text, /Pager skips the last page\nRepro: 21 items/);
  assert.match(sent.text, /report_outcome/);
  const after = ctx.store.getTask(ctx.task.id);
  assert.equal(after.stepId, "build");
  assert.equal(after.ball.state, "working");
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  assert.ok(summaries.includes("Changes requested in Tests & QA: Pager skips the last page · Review skipped"), summaries.join("\n"));
});

test("Request changes hands Build the project's own checks, or the fallback without them, and your feedback as written", async () => {
  const withTest = await reachTest({ commands: { test: { command: "pytest" } } });
  await withTest.workflow.requestChanges(withTest.gateway, withTest.task.id, "Pager skips {task.key}");
  const sent = withTest.sent.at(-1)!.text;
  assert.ok(sent.includes("- Tests: pytest\n- Lint: (none set)"), sent);
  assert.ok(sent.includes("Pager skips {task.key}"));

  const without = await reachTest();
  await without.workflow.requestChanges(without.gateway, without.task.id, "Pager skips");
  const bare = without.sent.at(-1)!.text;
  assert.ok(bare.includes("- Tests: (none set)") && bare.includes("If none is set, find the project's tests and checks in its README, agent instructions or CI, and run them."), bare);
});

test("Request changes with a project file that doesn't read still sends your feedback, and the timeline says why the checks are unset", async () => {
  const ctx = await reachTest({ commands: { test: { command: "pytest" } } });
  ctx.projectFile.error = "bad yaml";
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips");
  const sent = ctx.sent.at(-1)!.text;
  assert.ok(sent.includes("Pager skips") && sent.includes("- Tests: (none set)"), sent);
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  assert.ok(summaries.includes(`${PROJECT_FILE} doesn't read: bad yaml; the Build agent finds the project's checks itself.`), summaries.join("\n"));
});

test("a Skip Review run's continued block names its detour as done's target", async () => {
  const ctx = await reachTest();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  // Run tests runs on the way, even when this project's lack of a test command skips it then.
  assert.match(ctx.sent.at(-1)!.text, /Where each outcome sends the task: done → Run tests;/);
});

test("with Skip Review, the changes run's done returns straight to Tests & QA, and only that run's", async () => {
  const ctx = await reachTest();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  ctx.workflow.onTurnStarted(ctx.build, "c1-start");
  ctx.workflow.reportOutcome(ctx.build, { kind: "done", message: "Fixed the pager" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, "c1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  assert.equal(ctx.created.filter((c) => c.stepId === "review").length, 1, "no new Review agent");

  // A Build run you start by hand afterwards follows the normal route.
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  const manual = ctx.created.at(-1)!;
  assert.equal(manual.stepId, "build");
  ctx.workflow.reportOutcome(manual.agentId, { kind: "done", message: "Tidied" });
  await ctx.workflow.onTurnEnded(ctx.gateway, manual.agentId, "m1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
});

test("the Skip Review detour follows the requested run's agent, not the step's newest run", async () => {
  const ctx = await reachTest();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  ctx.workflow.onTurnStarted(ctx.build, "c1-start");
  // A second Build agent started by hand while the requested run works.
  const { agentId: side } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id, { provider: "codex" });
  assert.notEqual(side, ctx.build);
  ctx.workflow.reportOutcome(ctx.build, { kind: "done", message: "Fixed the pager" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, "c1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
});

test("the Skip Review detour is used once: a later done from the same session follows the normal route", async () => {
  const ctx = await reachTest();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  ctx.workflow.onTurnStarted(ctx.build, "c1-start");
  ctx.workflow.reportOutcome(ctx.build, { kind: "done", message: "Fixed the pager" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, "c1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");

  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: false, runAutomation: false });
  ctx.workflow.onTurnStarted(ctx.build, "c2-start");
  ctx.workflow.reportOutcome(ctx.build, { kind: "done", message: "Tidied" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, "c2", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
});

test("when no Build agent can take the feedback, Request changes fails and the task stays in Tests & QA", async () => {
  const ctx = await reachTest();
  ctx.store.setAgentState(ctx.build, "archived");
  ctx.gateway.createAgent = async () => {
    throw new Error("provider offline");
  };
  await assert.rejects(ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page"), /provider offline/);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  assert.match(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), /Couldn't start the Build agent: provider offline/);
});

test("without Skip Review, the changes go through Review as usual", async () => {
  const ctx = await reachTest();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page", { skipReview: false });
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Changes requested in Tests & QA: Pager skips the last page · through Review"));
  ctx.workflow.onTurnStarted(ctx.build, "c1-start");
  ctx.workflow.reportOutcome(ctx.build, { kind: "done", message: "Fixed the pager" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, "c1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(ctx.created.at(-1)!.stepId, "review");
});

test("in Bug fix, Request changes from Tests & QA reaches the Diagnose/Fix session", async () => {
  const ctx = await reachBugfixReview();
  await finish(ctx, "done", "Converged", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  const agentsBefore = ctx.created.length;
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Still fails on CRLF files");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "fix");
  assert.equal(ctx.created.length, agentsBefore);
  assert.equal(ctx.sent.at(-1)!.agentId, ctx.diagnose);
  assert.match(ctx.sent.at(-1)!.text, /## Changes requested in Test[\s\S]*Still fails on CRLF files/);
  assert.match(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), /Fix session continues/);
});

test("a busy or archived Build session hands the feedback to a fresh Build agent, and the timeline says why", async () => {
  const busy = await reachTest();
  busy.workflow.onTurnStarted(busy.build, "side-question");
  await busy.workflow.requestChanges(busy.gateway, busy.task.id, "Pager skips the last page");
  const fresh = busy.created.at(-1)!;
  assert.equal(fresh.stepId, "build");
  assert.notEqual(fresh.agentId, busy.build);
  assert.match(fresh.prompt, /^Implement this task following the approved plan[\s\S]*# FEAT-1 Playlist import[\s\S]*## Changes requested in Test[\s\S]*Pager skips the last page[\s\S]*report_outcome/);
  assert.match(busy.store.events(busy.task.id).map((e) => e.summary).join("\n"), /The Build session is still busy; starting a new Build agent/);

  const archived = await reachTest();
  archived.store.setAgentState(archived.build, "archived");
  await archived.workflow.requestChanges(archived.gateway, archived.task.id, "Pager skips the last page");
  assert.equal(archived.created.at(-1)!.stepId, "build");
  assert.match(archived.store.events(archived.task.id).map((e) => e.summary).join("\n"), /No Build session to continue; starting a new Build agent/);

  // The fresh agent's run carries the detour too.
  const agent = archived.created.at(-1)!.agentId;
  archived.workflow.reportOutcome(agent, { kind: "done", message: "Fixed" });
  await archived.workflow.onTurnEnded(archived.gateway, agent, "c1", completed, null);
  assert.equal(archived.store.getTask(archived.task.id).stepId, "test");
});

// --- Conflict resolution: Merge PR found conflicts, and the changes step's agent rebases ---

const REBASE = rebaseFeedback({ prNumber: 42, baseBranch: "release/2" });
const TRIVIAL = "Verdict: trivial\nRenumbered decision 52 after main's 51\n- DESIGN.md: both sides added a decision";

/** Asks Build to resolve the PR's conflicts from Tests & QA, and lets it report done with `message`. */
async function resolveConflicts(ctx: Awaited<ReturnType<typeof reachTest>>, message: string, turn = "c1") {
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, REBASE, { resolveConflicts: true });
  ctx.workflow.onTurnStarted(ctx.build, `${turn}-start`);
  ctx.workflow.reportOutcome(ctx.build, { kind: "done", message });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, turn, completed, null);
}

test("a trivial conflict resolution skips Review and goes through QA, which records again, to Tests & QA", async () => {
  const ctx = await reachTest({ qa: true });
  await resolveConflicts(ctx, TRIVIAL);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "qa");
  assert.equal(ctx.created.filter((c) => c.stepId === "review").length, 1, "no new Review agent");
  const qa = ctx.created.at(-1)!;
  assert.equal(qa.stepId, "qa");
  assert.match(qa.prompt, /This is QA round 2\./);
  await finish(ctx, "done", "Video 2", "q2");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  assert.ok(summaries.includes("Conflicts resolved (trivial): Renumbered decision 52 after main's 51"), summaries.join("\n"));
});

for (const [name, message] of [
  ["needs re-review", "Verdict: needs re-review\nMerged main's new pager API into the import\n- importer.ts: both sides changed paging"],
  ["no", "Rebased and pushed.\nMerged main's new pager API into the import"],
  ["an unreadable", "Verdict: mostly trivial\nMerged main's new pager API into the import"],
] as const) {
  test(`a conflict resolution with ${name} verdict goes through Review, which hears what changed, then to Tests & QA`, async () => {
    const ctx = await reachTest();
    await resolveConflicts(ctx, message);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
    const review = ctx.created.at(-1)!;
    assert.equal(review.stepId, "review");
    assert.match(review.prompt, /Merged main's new pager API into the import/);
    const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
    const first = message.startsWith("Verdict:") ? "Merged main's new pager API into the import" : "Rebased and pushed.";
    assert.ok(summaries.includes(`Conflicts resolved: needs re-review: ${first}`), summaries.join("\n"));
    await finish(ctx, "done", "Converged", "r2");
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  });
}

test("a conflict resolution that reports blocked stays in Build with the reason", async () => {
  const ctx = await reachTest();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, REBASE, { resolveConflicts: true });
  ctx.workflow.onTurnStarted(ctx.build, "c1-start");
  ctx.workflow.reportOutcome(ctx.build, { kind: "blocked", message: "importer.ts: both sides rewrote paging; can't keep both safely" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, "c1", completed, null);
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.stepId, "build");
  assert.deepEqual([task.ball.reason, task.ball.message], ["Agent is blocked", "importer.ts: both sides rewrote paging; can't keep both safely"]);
});

test("the conflict verdict is used once: a later done from the same session follows the normal route", async () => {
  const ctx = await reachTest();
  await resolveConflicts(ctx, TRIVIAL);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: false, runAutomation: false });
  ctx.workflow.onTurnStarted(ctx.build, "c2-start");
  ctx.workflow.reportOutcome(ctx.build, { kind: "done", message: TRIVIAL });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, "c2", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(ctx.store.events(ctx.task.id).filter((e) => e.summary.startsWith("Conflicts resolved")).length, 1);
});

test("a conflict resolution is noted on the timeline and sends Build the resolution prompt, or a fresh Build agent Build's prompt with it", async () => {
  const ctx = await reachTest();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, REBASE, { resolveConflicts: true });
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  assert.ok(summaries.includes("Conflict resolution requested in Tests & QA: PR #42 conflicts with `release/2`, so it can't merge. · Review if needed"), summaries.join("\n"));
  const sent = ctx.sent.at(-1)!;
  assert.equal(sent.agentId, ctx.build);
  assert.match(sent.text, /## Conflict resolution requested in Tests & QA/);
  assert.match(sent.text, /rebase this branch onto `origin\/release\/2`/);
  assert.match(sent.text, /--force-with-lease/);
  assert.match(sent.text, /`Verdict: trivial`/);
  assert.match(sent.text, /fix what the resolution broke\.\n\nRun the project's checks:\n- Tests: \(none set\)/);
  assert.match(sent.text, /report_outcome/);

  const archived = await reachTest();
  archived.store.setAgentState(archived.build, "archived");
  await archived.workflow.requestChanges(archived.gateway, archived.task.id, REBASE, { resolveConflicts: true });
  const fresh = archived.created.at(-1)!;
  assert.equal(fresh.stepId, "build");
  assert.match(fresh.prompt, /^Implement this task following the approved plan[\s\S]*## Conflict resolution requested in Tests & QA[\s\S]*`Verdict: trivial`/);
  archived.workflow.reportOutcome(fresh.agentId, { kind: "done", message: TRIVIAL });
  await archived.workflow.onTurnEnded(archived.gateway, fresh.agentId, "c1", completed, null);
  assert.equal(archived.store.getTask(archived.task.id).stepId, "test");
});

test("a conflict resolution rebases onto the PR's current base, not the branch the task started from", async () => {
  const ctx = await reachTest();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, rebaseFeedback({ prNumber: 42, baseBranch: "release/3" }), { resolveConflicts: true, prBase: "release/3" });
  assert.match(ctx.sent.at(-1)!.text, /rebase this branch onto `origin\/release\/3`/);
});

test("in Bug fix, a conflict resolution reaches the Fix session, and a trivial verdict returns to Tests & QA", async () => {
  const ctx = await reachBugfixReview();
  await finish(ctx, "done", "Converged", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, REBASE, { resolveConflicts: true });
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "fix");
  assert.equal(ctx.sent.at(-1)!.agentId, ctx.diagnose);
  assert.match(ctx.sent.at(-1)!.text, /## Conflict resolution requested in Tests & QA/);
  ctx.workflow.onTurnStarted(ctx.diagnose, "c1-start");
  ctx.workflow.reportOutcome(ctx.diagnose, { kind: "done", message: TRIVIAL });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.diagnose, "c1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  assert.equal(ctx.created.filter((c) => c.stepId === "review").length, 1, "no new Review agent");
});

test("after a trivial conflict resolution and QA's report, the card reads ready to merge with the summary, until the next Request changes", async () => {
  const ctx = await reachTest({ qa: true });
  await resolveConflicts(ctx, TRIVIAL);
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Agent is working");
  await finish(ctx, "done", "Video and steps", "q2");
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.ball.reason, task.ball.message], ["Ready to merge: conflicts resolved (trivial)", "Renumbered decision 52 after main's 51\n- DESIGN.md: both sides added a decision"]);

  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  ctx.workflow.onTurnStarted(ctx.build, "c2-start");
  ctx.workflow.reportOutcome(ctx.build, { kind: "done", message: "Fixed the pager" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, "c2", completed, null);
  await finish(ctx, "done", "Video 3", "q3");
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Ready for you: Tests & QA");
});

test("after a needs re-review conflict resolution, the card reads as usual in Tests & QA", async () => {
  const ctx = await reachTest({ qa: true });
  await resolveConflicts(ctx, "Verdict: needs re-review\nMerged main's pager API");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  await finish(ctx, "done", "Converged", "r2");
  await finish(ctx, "done", "Video and steps", "q2");
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Ready for you: Tests & QA");
});

/** A track whose Review sends issues back to Build, and whose Test requests changes from Build. */
const reworkTracks = trackSource<PromptedTrack>([
  {
    id: "rework",
    name: "Rework",
    description: "Build, review, test.",
    workspace: "worktree",
    steps: [
      BACKLOG,
      { id: "build", name: "Build", exit: "auto", agent: true, prompt: "Build {task.title}" },
      { id: "review", name: "Review", exit: "auto", routes: { issues: "build" }, agent: true, prompt: "Review {task.title}" },
      { id: "test", name: "Test", exit: "human", agent: false, changes: "build" },
      DONE,
    ],
  },
]);

test("requested runs never count toward the visit cap", async () => {
  const ctx = await reachReview({ trackId: "rework", tracks: reworkTracks });
  await finish(ctx, "done", "Looks good", "r1");
  const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
  for (let round = 1; round <= 3; round++) {
    await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, `Round ${round}`);
    ctx.workflow.onTurnStarted(build, `c${round}-start`);
    ctx.workflow.reportOutcome(build, { kind: "done", message: `Fixed round ${round}` });
    await ctx.workflow.onTurnEnded(ctx.gateway, build, `c${round}`, completed, null);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test", `round ${round}`);
  }
  // Review's issues route into Build: one routed visit so far, so it's allowed.
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: true });
  await finish(ctx, "issues", "1. Off-by-one", "r2");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.doesNotMatch(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), /Stopped looping/);
});

// --- Send back (from Review) ---

const SEND_BACK = "Main moved: the pager API is gone\nRebuild the pager on the cursor API, then re-run the import tests.";

test("Review's issues send the task back to Build: the Build session continues with the reason and the current definition", async () => {
  const ctx = await reachReview({ trackId: "rework", tracks: reworkTracks });
  const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
  ctx.store.updateTask(ctx.task.id, { description: "Import playlists through the cursor API" }, "agent");
  const agentsBefore = ctx.created.length;
  await finish(ctx, "issues", SEND_BACK, "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.equal(ctx.created.length, agentsBefore, "no new agent");
  const sent = ctx.sent.at(-1)!;
  assert.equal(sent.agentId, build);
  assert.match(sent.text, /^## Sent back from Review\n/);
  assert.ok(sent.text.includes(SEND_BACK), sent.text);
  assert.match(sent.text, /## Current definition[\s\S]*Import playlists through the cursor API/);
  assert.match(sent.text, /report_outcome/);
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  assert.ok(summaries.includes("Sent back from Review: Main moved: the pager API is gone"), summaries.join("\n"));
});

test("after a send-back, Build's done returns the task to Review with a fresh Review agent", async () => {
  const ctx = await reachReview({ trackId: "rework", tracks: reworkTracks });
  const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
  const review = ctx.created.at(-1)!.agentId;
  await finish(ctx, "issues", SEND_BACK, "r1");
  await finish(ctx, "done", "Rebuilt the pager on the cursor API", "b2");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  const next = ctx.created.at(-1)!;
  assert.equal(next.stepId, "review");
  assert.notEqual(next.agentId, review);
  assert.notEqual(next.agentId, build);
});

test("a busy, archived or unreachable Build session hands the send-back to a fresh Build agent, and the timeline says why", async () => {
  const cases = [
    { name: "busy", prepare: (ctx: Awaited<ReturnType<typeof reachReview>>, build: string) => ctx.workflow.onTurnStarted(build, "side"), why: /The Build session is still busy; starting a new Build agent/ },
    { name: "archived", prepare: (ctx: Awaited<ReturnType<typeof reachReview>>, build: string) => void ctx.store.setAgentState(build, "archived"), why: /No Build session to continue; starting a new Build agent/ },
    { name: "unreachable", prepare: (ctx: Awaited<ReturnType<typeof reachReview>>, build: string) => void ctx.sendFailures.add(build), why: /Couldn't continue the Build session; starting a new Build agent/ },
  ];
  for (const { name, prepare, why } of cases) {
    const ctx = await reachReview({ trackId: "rework", tracks: reworkTracks });
    const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
    prepare(ctx, build);
    await finish(ctx, "issues", SEND_BACK, "r1");
    const fresh = ctx.created.at(-1)!;
    assert.equal(fresh.stepId, "build", name);
    assert.notEqual(fresh.agentId, build, name);
    assert.match(fresh.prompt, /^Build Playlist import\n\n## Sent back from Review\n[\s\S]*Rebuild the pager on the cursor API[\s\S]*report_outcome/, name);
    assert.doesNotMatch(fresh.prompt, /## Current definition/, name);
    assert.match(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), why, name);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build", name);
  }
});

test("a send-back whose fresh Build agent can't start leaves the task in Build with a note", async () => {
  const ctx = await reachReview({ trackId: "rework", tracks: reworkTracks });
  const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
  ctx.store.setAgentState(build, "archived");
  ctx.gateway.createAgent = async () => {
    throw new Error("provider offline");
  };
  await finish(ctx, "issues", SEND_BACK, "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.match(ctx.store.events(ctx.task.id)[0]!.summary, /Couldn't start the Build agent: provider offline/);
});

test("send-backs count toward the visit cap: a fourth Build run stops in Review and hands over", async () => {
  const ctx = await reachReview({ trackId: "rework", tracks: reworkTracks });
  // Build's first run came from a manual move, so two routed send-backs bring it to 3 runs.
  for (let round = 1; round <= 2; round++) {
    await finish(ctx, "issues", `Round ${round}: rebuild`, `r${round}`);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build", `round ${round}`);
    await finish(ctx, "done", "Rebuilt", `b${round + 1}`);
  }
  await finish(ctx, "issues", "Round 3: rebuild", "r3");
  const after = ctx.store.getTask(ctx.task.id);
  assert.equal(after.stepId, "review");
  assert.equal(ctx.store.events(ctx.task.id)[0]!.summary, "Stopped looping: Build has already run 3 times. Over to you.");
});

test("Request changes is refused in steps without one: Decide, a human step without changes, an agent step", async () => {
  const research = setup("research");
  await research.workflow.move(research.gateway, research.task.id, "decide", { stopRunning: true, runAutomation: false });
  await assert.rejects(research.workflow.requestChanges(research.gateway, research.task.id, "Pick B"), /Decide has no Request changes/);

  const loop = await reachReview();
  await loop.workflow.move(loop.gateway, loop.task.id, "test", { stopRunning: true, runAutomation: false });
  await assert.rejects(loop.workflow.requestChanges(loop.gateway, loop.task.id, "Again"), /Test has no Request changes/);
  assert.equal(loop.store.getTask(loop.task.id).stepId, "test");

  const building = await startedInWorktree();
  await assert.rejects(building.workflow.requestChanges(building.gateway, building.task.id, "Faster"), /Build has no Request changes/);
});

test("once the task's PR has merged, Request changes from Tests & QA asks Build for a follow-up PR", async () => {
  const ctx = await reachTest();
  ctx.github.result = found("merged");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "One more thing");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.match(ctx.sent.at(-1)!.text, /titled "Follow-up to #42/);
});

test("with a closed PR, both the continued and the fresh agent are told to reopen it or open a new one against the base", async () => {
  const continued = await reachTest();
  continued.github.result = found("closed");
  await continued.workflow.refreshPullRequest(continued.gateway, continued.task.id);
  await continued.workflow.requestChanges(continued.gateway, continued.task.id, "Pager skips the last page");
  assert.match(continued.sent.at(-1)!.text, /Reopen it \(`gh pr reopen 42`\)\. If it can't be reopened, open a new draft PR from this branch against `release\/2`/);

  const fresh = await reachTest();
  fresh.github.result = found("closed");
  await fresh.workflow.refreshPullRequest(fresh.gateway, fresh.task.id);
  fresh.store.setAgentState(fresh.build, "archived");
  await fresh.workflow.requestChanges(fresh.gateway, fresh.task.id, "Pager skips the last page");
  assert.match(fresh.created.at(-1)!.prompt, /gh pr reopen 42[\s\S]*against `release\/2`/);
});

// --- Deploy ---

/** Takes a Feature task through Test to Deploy, where its deploy script waits for you. */
async function reachDeploy(options: { trackId?: string; qa?: boolean } = {}) {
  const ctx = await reachTest(options);
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "deploy");
  return ctx;
}

/** Skips the deploy script waiting in Deploy, then finishes Deploy. */
async function finishDeploy(ctx: Pick<Awaited<ReturnType<typeof reachDeploy>>, "workflow" | "gateway" | "task">) {
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
}

test("Done with Tests & QA moves the task to Deploy and keeps its workspace; Done with Deploy reaches Done and cleans up", async () => {
  const ctx = await reachDeploy();
  assert.deepEqual(ctx.archived, []);
  assert.equal(ctx.store.latestSnapshot(ctx.task.id), null);
  const deploy = ctx.store.getTask(ctx.task.id);
  assert.equal(deploy.workspaceId, "wks_1");
  assert.equal(deploy.ball.state, "needs_me");
  assert.equal(deploy.ball.reason, "Deploy: waiting for you to run it");

  await finishDeploy(ctx);
  const done = ctx.store.getTask(ctx.task.id);
  assert.equal(done.stepId, "done");
  assert.ok(ctx.store.latestSnapshot(ctx.task.id));
  assert.deepEqual(ctx.archived, ["wks_1"]);
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "You finished Deploy"));
});

test("Request changes from Deploy goes to Build, and with Skip Review through QA to Tests & QA, which offers Merge PR", async () => {
  const ctx = await reachDeploy({ qa: true });
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "The reload broke the sidebar");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.equal(ctx.sent.at(-1)!.agentId, ctx.build);
  assert.match(ctx.sent.at(-1)!.text, /## Changes requested in Deploy/);
  ctx.workflow.onTurnStarted(ctx.build, "c1-start");
  ctx.workflow.reportOutcome(ctx.build, { kind: "done", message: "Fixed the sidebar" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.build, "c1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "qa");
  assert.equal(ctx.created.filter((c) => c.stepId === "review").length, 1, "Review skipped");
  ctx.github.result = found("open");
  await finish(ctx, "done", "Video of the follow-up", "q2");
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.stepId, "test");
  assert.equal(humanStep(builtinTracks.find("feature")!, task)?.merge?.label, "Merge PR #42");
  assert.deepEqual(ctx.archived, []);
});

test("on a track without QA, Skip Review from Deploy returns to Tests & QA", async () => {
  const noQa = trackSource<PromptedTrack>(BUILTIN_PROMPTED_TRACKS.map((t) => (t.id === "feature" ? { ...t, steps: t.steps.filter((c) => c.id !== "qa") } : t)));
  const ctx = await reachReview({ trackId: "feature", tracks: noQa });
  await finish(ctx, "done", "Converged", "r1");
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "deploy");
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "The reload broke the sidebar");
  await finish(ctx, "done", "Fixed the sidebar", "c1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
});

test("Request changes from Deploy after the PR merged asks Build for a follow-up PR", async () => {
  const ctx = await reachDeploy();
  ctx.github.result = found("merged");
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "The reload broke the sidebar");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  const text = ctx.sent.at(-1)!.text;
  assert.match(text, /PR #42 \(https:\/\/github\.com\/o\/r\/pull\/42\) has merged/);
  assert.match(text, /open a new draft PR from this branch against `release\/2` titled "Follow-up to #42/);

  // A fresh Build agent gets the same.
  const fresh = await reachDeploy();
  fresh.github.result = found("merged");
  await fresh.workflow.refreshPullRequest(fresh.gateway, fresh.task.id);
  fresh.store.setAgentState(fresh.build, "archived");
  await fresh.workflow.requestChanges(fresh.gateway, fresh.task.id, "The reload broke the sidebar");
  assert.match(fresh.created.at(-1)!.prompt, /Follow-up to #42/);
});

test("a project that defines nothing for Deploy passes straight through it to Done and cleanup; moving in without automation skips nothing", async () => {
  const ctx = await reachTest({ deploys: false });
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Deploy skipped: repo defines no deploy prompt or deploy command"));
  assert.deepEqual(ctx.archived, ["wks_1"]);

  const manual = await reachTest({ deploys: false });
  await manual.workflow.move(manual.gateway, manual.task.id, "deploy", { stopRunning: true, runAutomation: false });
  assert.equal(manual.store.getTask(manual.task.id).stepId, "deploy");
});

test("a tracker that starts later records the result of a deploy the old Deploy step started, and frees the task", async () => {
  const ctx = await reachDeploy();
  // A deploy the old code started, still running when the plugin reloaded into this one.
  const id = ctx.store.beginDeploy({ taskId: ctx.task.id, kind: "deploy", command: "./deploy.sh", env: [], deadline: ctx.clock.now + 60_000, timeoutMinutes: 1, summary: "Deploy started: ./deploy.sh" });
  ctx.store.deployStarted(id, { pid: 4100, bootTime: ctx.runner.boot.time, dir: `/runs/${id}` });
  ctx.runner.finish(id, 0, "Reloaded.");
  const later = new Workflow(ctx.store, builtinPromptedTracks, () => [], { runner: ctx.runner.runner, now: () => ctx.clock.now });
  await later.reconcileDeploys(null);
  assert.equal(ctx.store.events(ctx.task.id).find((e) => e.summary === "Deploy succeeded")?.detail, "Reloaded.");
  assert.equal(later.deploys.running(), false);
  ctx.store.assertNoProjectRun(ctx.task.id);
});

// --- Done: snapshot and cleanup ---

const snapshots = (store: Store, taskId: string) => store.events(taskId).filter((e) => e.kind === "snapshot");

test("moving a task to Done takes a snapshot of where its work ended up", async () => {
  const { workflow, gateway, task, store, inspected } = setup();
  await startSession(workflow, gateway, task.id);
  await workflow.move(gateway, task.id, "done", { stopRunning: true, runAutomation: true });
  assert.equal(store.getTask(task.id).stepId, "done");
  assert.deepEqual(inspected, ["/worktrees/task"]);
  const { at: _at, ...snapshot } = store.latestSnapshot(task.id)!;
  assert.deepEqual(snapshot, {
    branch: "task/playlist-import",
    head: "abc1234def5678",
    base: "main",
    pr: { url: "https://github.com/me/repo/pull/12", number: 12, state: "merged" },
    diff: { files: 5, additions: 120, deletions: 30 },
    notes: [],
  });
  assert.deepEqual(
    snapshots(store, task.id).map((e) => e.summary),
    ["Snapshot: task/playlist-import @ abc1234 · PR #12 merged · 5 files +120 −30"],
  );
});

test("every route into Done takes exactly one snapshot", async () => {
  // Approving a Build that leads straight to Done.
  const quick = setup("small", oneStepTracks);
  await quick.workflow.move(quick.gateway, quick.task.id, "build", { stopRunning: true, runAutomation: true });
  await finish(quick, "done", "Changed", "b1");
  await quick.workflow.approve(quick.gateway, quick.task.id);
  assert.equal(quick.store.getTask(quick.task.id).stepId, "done");
  assert.equal(snapshots(quick.store, quick.task.id).length, 1);

  // "Done with Tests & QA", then "Done with Deploy".
  const feature = await reachReview({ trackId: "feature" });
  await finish(feature, "done", "No problems", "r1");
  await feature.workflow.completeHumanStep(feature.gateway, feature.task.id);
  assert.equal(snapshots(feature.store, feature.task.id).length, 0, "not at Test");
  await finishDeploy(feature);
  assert.equal(snapshots(feature.store, feature.task.id).length, 1);

  // A workflow advance: Review routes `done` straight to Done.
  const auto = setup("loop", trackSource([
    { id: "loop", name: "Loop", description: "", workspace: "worktree", steps: [BACKLOG, { id: "review", name: "Review", exit: "auto", agent: true, prompt: "Review" }, DONE] },
  ]));
  await auto.workflow.move(auto.gateway, auto.task.id, "review", { stopRunning: true, runAutomation: true });
  await finish(auto, "done", "Fine", "r1");
  assert.equal(auto.store.getTask(auto.task.id).stepId, "done");
  assert.equal(snapshots(auto.store, auto.task.id).length, 1);
});

test("a partial read keeps what it got and notes what it couldn't", async () => {
  const { workflow, gateway, task, store, worktree } = setup();
  await startSession(workflow, gateway, task.id);
  worktree.pr = "unknown";
  worktree.diff = null;
  worktree.notes = ["Diff stat: no base branch"];
  await workflow.move(gateway, task.id, "done", { stopRunning: true, runAutomation: true });
  const snapshot = store.latestSnapshot(task.id)!;
  assert.equal(snapshot.branch, "task/playlist-import");
  assert.equal(snapshot.pr, null);
  assert.deepEqual(snapshot.notes, ["Diff stat: no base branch", "PR: couldn't check"]);
  assert.equal(snapshots(store, task.id)[0]!.summary, "Snapshot: task/playlist-import @ abc1234");
});

test("a worktree that can't be read still moves the task, with a snapshot made of notes", async () => {
  const { workflow, gateway, task, store } = setup();
  await startSession(workflow, gateway, task.id);
  gateway.inspectWorktree = async () => {
    throw new Error("not a git repository");
  };
  const moved = await workflow.move(gateway, task.id, "done", { stopRunning: true, runAutomation: true });
  assert.equal(moved.stepId, "done");
  const { at: _at, ...snapshot } = store.latestSnapshot(task.id)!;
  assert.deepEqual(snapshot, {
    branch: null, head: null, base: "main", pr: null, diff: null,
    notes: ["Worktree: couldn't read it (not a git repository)"],
  });
});

test("reaching Done again takes a new snapshot; the newest is the one shown", async () => {
  const { workflow, gateway, task, store, worktree, archive } = setup();
  await startSession(workflow, gateway, task.id);
  archive.error = "keep the workspace for this test";
  await workflow.move(gateway, task.id, "done", { stopRunning: true, runAutomation: true });
  await workflow.move(gateway, task.id, "build", { stopRunning: true, runAutomation: false });
  worktree.head = "fff9999aaa";
  await workflow.move(gateway, task.id, "done", { stopRunning: true, runAutomation: true });
  assert.equal(snapshots(store, task.id).length, 2);
  assert.equal(store.latestSnapshot(task.id)!.head, "fff9999aaa");
});

test("a snapshot summary names what it could read", () => {
  const empty = { branch: null, head: null, base: null, pr: null, diff: null, notes: [] };
  assert.equal(snapshotSummary(empty), "nothing could be read");
  assert.equal(
    snapshotSummary({ ...empty, head: "0123456789", pr: { url: "u", number: null, state: "open" }, diff: { files: 1, additions: 2, deletions: 0 } }),
    "0123456 · PR open · 1 file +2 −0",
  );
});

/** A task whose Build session finished; the next move decides what happens at Done. */
async function finishedWork(trackId = "feature") {
  const ctx = setup(trackId);
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  return { ...ctx, agentId };
}

test("a task reopened after cleanup continues on its branch in a fresh worktree", async () => {
  const { workflow, gateway, task, store, created, git } = await finishedWork();
  await workflow.move(gateway, task.id, "done", { stopRunning: true, runAutomation: true });
  assert.equal(store.getTask(task.id).workspaceId, null);
  git.branch = "release/9"; // the project checkout moved on; the task's base doesn't

  await workflow.move(gateway, task.id, "build", { stopRunning: true, runAutomation: true });
  const reopened = created.at(-1)!;
  assert.equal(reopened.stepId, "build");
  assert.equal(reopened.workspaceId, null, "a new workspace");
  assert.equal(reopened.checkoutBranch, "task/playlist-import");
  assert.equal(reopened.base, undefined);
  assert.equal(store.getTask(task.id).workspaceId, "wks_2");
  assert.equal(store.baseBranch(task.id), "main");
  assert.match(reopened.prompt, /`main`/, "{task.base} still renders the original base");
  assert.match(store.events(task.id).map((e) => e.summary).join("\n"), /Workspace re-created on task\/playlist-import/);
});

test("a task whose branch is gone starts a fresh worktree off its base, and says so", async () => {
  const { workflow, gateway, task, store, created, branches, git } = await finishedWork();
  await workflow.move(gateway, task.id, "done", { stopRunning: true, runAutomation: true });
  branches.delete("task/playlist-import");
  git.branch = "release/9";
  await workflow.move(gateway, task.id, "build", { stopRunning: true, runAutomation: true });
  const reopened = created.at(-1)!;
  assert.equal(reopened.checkoutBranch, undefined);
  assert.equal(reopened.base, "main");
  assert.equal(store.baseBranch(task.id), "main");
  assert.match(store.events(task.id).map((e) => e.summary).join("\n"), /Branch task\/playlist-import is gone; started a fresh worktree off main/);
});

test("a step that continues a session cleaned up with its workspace starts fresh, with a note", async () => {
  const ctx = await reachReview();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", { stopRunning: true, runAutomation: true });
  const build = ctx.store.agentsForTask(ctx.task.id).find((a) => a.stepId === "build")!;
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.created.at(-1)!.agentId, "r-stop", { kind: "canceled" }, null);
  assert.equal(ctx.store.getTask(ctx.task.id).workspaceId, null);
  assert.equal(ctx.store.agent(build.agentId)!.state, "archived");

  const sentBefore = ctx.sent.length;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "fix", { stopRunning: true, runAutomation: true });
  assert.equal(ctx.sent.length, sentBefore, "the archived Build session isn't continued");
  assert.equal(ctx.created.at(-1)!.stepId, "fix");
  assert.equal(ctx.created.at(-1)!.checkoutBranch, "task/playlist-import");
  assert.match(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), /No Build session to continue; starting a new Fix agent/);
});

test("an agent ending its turn in a step its track no longer has leaves the task there, with a note", async () => {
  const loop = loopTracks.find("loop")!;
  let current: PromptedTrack = loop;
  const tracks: TrackSource<PromptedTrack> = { list: () => [current], find: (id) => (id === "loop" ? current : undefined) };
  const { workflow, gateway, task, store } = setup("loop", tracks);
  await workflow.move(gateway, task.id, "fix", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(workflow, gateway, task.id);
  current = { ...loop, steps: loop.steps.filter((c) => c.id !== "fix") };
  workflow.reportOutcome(agentId, { kind: "done", message: "Fixed" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  assert.equal(store.getTask(task.id).stepId, "fix");
  assert.ok(store.events(task.id).some((e) => e.summary === "fix isn't a step of Loop any more; not routed"));

  await workflow.move(gateway, task.id, "review", { stopRunning: true, runAutomation: false });
  assert.equal(store.getTask(task.id).stepId, "review");
  assert.ok(store.events(task.id).some((e) => e.summary === "Moved by you: fix → Review"));
});

test("a customized track's renamed step starts its agent with the inherited built-in prompt", async () => {
  const d = mkdtempSync(join(tmpdir(), "tracks-"));
  writeFileSync(join(d, "quick.yaml"), "id: quick\ncolumns:\n  - { id: build, name: Ship it, exit: approve }\n");
  const { workflow, gateway, task, created } = setup("quick", new TrackRegistry(d));
  await startSession(workflow, gateway, task.id);
  assert.equal(created[0]!.title, "QUICK-1 · Playlist import · Ship it");
  assert.match(created[0]!.prompt, /^Make this change, then open a draft pull request\.\n\n# QUICK-1 Playlist import/);
});

test("previewPrompt renders a draft's step prompt exactly as starting the session sends it, attachments included", async () => {
  const store = new Store(new DatabaseSync(":memory:"), builtinPromptedTracks);
  const workflow = new Workflow(store, builtinPromptedTracks, () => [{ name: "spec.pdf", path: "/data/spec.pdf" }]);
  const { gateway, created } = fakeGateway();
  const task = store.createTask({ title: "Playlist import", description: "Import playlists", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  const quick = builtinPromptedTracks.find("quick")!;
  const draft: PromptedTrack = { ...quick, steps: quick.steps.map((c) => (c.id === "build" ? { ...c, prompt: "Draft prompt for {task.key}: {task.title}" } : c)) };
  const preview = await workflow.previewPrompt(gateway, task.id, draft, { stepId: "build" });
  assert.match(preview, /^Draft prompt for QUICK-1: Playlist import\n\n## Attached files\n\n.*\n\n- spec\.pdf: \/data\/spec\.pdf/);
  assert.equal(created.length, 0, "a preview starts nothing");
  assert.equal(store.getTask(task.id).stepId, "backlog", "a preview moves nothing");
  const shipped = await workflow.previewPrompt(gateway, task.id, quick, { stepId: "build" });
  await startSession(workflow, gateway, task.id);
  assert.equal(created[0]!.prompt, shipped);
});

// --- Merge PR (decision 44) ---

const SHA = "0123456789abcdef0123456789abcdef01234567";
/** What you confirmed in the "Are you sure?": the fake gh's PR and repository. */
const CONFIRMED = { headSha: SHA, baseBranch: "main", method: "merge" as const };

/** A Feature task in Test whose PR is open. */
async function reachTestWithOpenPr(options: { deploys?: false; deletesBranchAfterMerge?: () => Promise<boolean> } = {}) {
  const ctx = await reachTest(options);
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "open" });
  // GitHub's answer once merged, for the lookups that follow (Deploy's entry).
  ctx.github.result = found("merged");
  return ctx;
}

test("a task moved to Done while its PR merged, its worktree cleaned up meanwhile, deletes the branch from the project's checkout", async () => {
  const ctx = await reachTestWithOpenPr();
  let release!: () => void;
  ctx.ghCli.gh.mergeGate = new Promise((resolve) => (release = resolve));
  const merging = ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED);
  for (let i = 0; i < 1000 && !ctx.ghCli.calls.some((c) => c.args[1] === "merge"); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(ctx.ghCli.calls.some((c) => c.args[1] === "merge"), "Merge PR never ran gh pr merge");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", { stopRunning: true, runAutomation: true });
  assert.deepEqual(ctx.archived, ["wks_1"], "the worktree was cleaned up during the merge");
  release();
  assert.equal((await merging).stepId, "done");
  assert.deepEqual(ctx.deletions.map((d) => d.projectPath), ["/repo"]);
});

test("Merge PR's confirmation is looked up in the task's worktree", async () => {
  const ctx = await reachTestWithOpenPr();
  const confirmation = await ctx.workflow.prepareMerge(ctx.gateway, ctx.task.id);
  assert.equal(confirmation.prNumber, 42);
  assert.equal(confirmation.headSha, SHA);
  assert.equal(confirmation.method, "merge");
  assert.equal(ctx.ghCli.calls[0]!.cwd, "/worktrees/task");
  assert.deepEqual(ctx.ghCli.calls[0]!.args.slice(0, 3), ["pr", "view", "42"]);
  assert.equal(confirmation.deletesBranch, true, "the setting is on by default");
  const off = await reachTestWithOpenPr({ deletesBranchAfterMerge: async () => false });
  assert.equal((await off.workflow.prepareMerge(off.gateway, off.task.id)).deletesBranch, false);
});

test("Merge PR is refused where the step doesn't offer it: no open PR, or hooks that haven't finished", async () => {
  const draft = await reachTest();
  draft.store.recordPullRequest(draft.task.id, { number: 42, url: PR_URL, state: "draft" });
  await assert.rejects(draft.workflow.prepareMerge(draft.gateway, draft.task.id), /no open PR to merge/);
  await assert.rejects(draft.workflow.startMerge(draft.gateway, draft.task.id, CONFIRMED), /no open PR to merge/);

  // Deploy offers Merge PR too, but not before its hooks have finished.
  const deploy = await reachDeploy();
  deploy.store.recordPullRequest(deploy.task.id, { number: 42, url: PR_URL, state: "open" });
  await assert.rejects(deploy.workflow.prepareMerge(deploy.gateway, deploy.task.id), /Deploy's hooks haven't finished/);
  assert.equal(deploy.ghCli.calls.length, 0, "gh never ran");
});

test("Merge PR merges at the confirmed head, deletes the remote branch, notes both and moves on to Deploy as Done with Tests & QA does", async () => {
  const ctx = await reachTestWithOpenPr();
  const task = await ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED);
  const merge = ctx.ghCli.calls.find((c) => c.args[1] === "merge")!;
  assert.deepEqual(merge.args, ["pr", "merge", "42", "--merge", "--match-head-commit", SHA]);
  assert.equal(merge.cwd, "/worktrees/task");
  assert.equal(task.stepId, "deploy");
  assert.equal(task.pr?.state, "merged");
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  assert.ok(summaries.includes("Merged PR #42 (merge)"), summaries.join("\n"));
  assert.ok(!summaries.includes("PR #42 merged"), "one merged event, not two");
  assert.ok(summaries.includes("You finished Tests & QA"), summaries.join("\n"));
  assert.deepEqual(ctx.deletions, [{ projectPath: "/worktrees/task", branch: "task/playlist-import", side: "remote", expectedHead: SHA }]);
  // Events are newest first: the delete is noted before the step completes.
  const deleted = summaries.indexOf("Deleted the remote branch task/playlist-import");
  assert.ok(deleted > summaries.indexOf("You finished Tests & QA"), summaries.join("\n"));
});

test("Merge PR moves a PR stacked on the merged branch onto the merged PR's base before deleting the branch, so GitHub doesn't close it", async () => {
  const ctx = await reachTestWithOpenPr();
  ctx.stacked.set(9, "task/playlist-import");
  assert.equal((await ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED)).stepId, "deploy");
  assert.deepEqual(ctx.closedByDelete, [], "GitHub closed the stacked PR");
  assert.deepEqual(ctx.retargets, [{ projectPath: "/worktrees/task", number: 9, base: "main" }]);
  assert.equal(ctx.deletions.length, 1);
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  const moved = summaries.indexOf("Retargeted PR #9 onto main before deleting task/playlist-import");
  assert.ok(moved > summaries.indexOf("Deleted the remote branch task/playlist-import"), summaries.join("\n"));
});

test("Merge PR keeps the remote branch when a stacked PR can't be moved off it, or the PRs on it can't be listed", async () => {
  const failing = await reachTestWithOpenPr();
  failing.stacked.set(9, "task/playlist-import");
  failing.retargetFailures.set(9, new Error("GraphQL: refused\nmore"));
  assert.equal((await failing.workflow.startMerge(failing.gateway, failing.task.id, CONFIRMED)).stepId, "deploy");
  assert.equal(failing.stacked.get(9), "task/playlist-import");
  assert.deepEqual(failing.closedByDelete, []);
  assert.ok(failing.store.events(failing.task.id).some((e) => e.summary === "Kept the remote branch task/playlist-import: PR #9 is still based on it (couldn't move it onto main: GraphQL: refused)"));

  const unlisted = await reachTestWithOpenPr();
  unlisted.stacking.error = new Error("error connecting to api.github.com");
  assert.equal((await unlisted.workflow.startMerge(unlisted.gateway, unlisted.task.id, CONFIRMED)).stepId, "deploy");
  assert.ok(!unlisted.store.events(unlisted.task.id).some((e) => e.summary.startsWith("Deleted the remote branch")));
  assert.ok(unlisted.store.events(unlisted.task.id).some((e) => e.summary === "Kept the remote branch task/playlist-import: couldn't check for PRs based on it (error connecting to api.github.com)"));
});

test("with the setting off, Merge PR deletes no branch and notes none", async () => {
  const ctx = await reachTestWithOpenPr({ deletesBranchAfterMerge: async () => false });
  const task = await ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED);
  assert.equal(task.stepId, "deploy");
  assert.deepEqual(ctx.deletions, []);
  assert.ok(!ctx.store.events(ctx.task.id).some((e) => e.summary.includes("remote branch")));
});

test("a branch delete that fails or is skipped leaves a note, and the merge still moves on to Deploy", async () => {
  const failing = await reachTestWithOpenPr();
  failing.deletion.set("remote", new Error("push failed\nmore"));
  assert.equal((await failing.workflow.startMerge(failing.gateway, failing.task.id, CONFIRMED)).stepId, "deploy");
  assert.ok(failing.store.events(failing.task.id).some((e) => e.summary === "Couldn't delete the remote branch task/playlist-import: push failed"));

  const moved = await reachTestWithOpenPr();
  moved.deletion.set("remote", { result: "skipped", reason: "it has moved since the PR merged" });
  moved.stacked.set(9, "task/playlist-import");
  assert.equal((await moved.workflow.startMerge(moved.gateway, moved.task.id, CONFIRMED)).stepId, "deploy");
  assert.ok(moved.store.events(moved.task.id).some((e) => e.summary === "Kept the remote branch task/playlist-import: it has moved since the PR merged"));
  assert.deepEqual(moved.retargets, [], "a PR stacked on the kept branch stays on it");
});

test("a task moved while its PR merged stays where you put it, and its branch is still deleted", async () => {
  const ctx = await reachTestWithOpenPr();
  let release!: () => void;
  ctx.ghCli.gh.mergeGate = new Promise((resolve) => (release = resolve));
  const merging = ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED);
  for (let i = 0; i < 1000 && !ctx.ghCli.calls.some((c) => c.args[1] === "merge"); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(ctx.ghCli.calls.some((c) => c.args[1] === "merge"), "Merge PR never ran gh pr merge");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: false, runAutomation: false });
  release();
  assert.equal((await merging).stepId, "build");
  assert.equal(ctx.deletions.length, 1);
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Deleted the remote branch task/playlist-import"));
});

test("Merge PR is refused when the PR's base or the repository's merge method changed since you confirmed", async () => {
  const retargeted = await reachTestWithOpenPr();
  retargeted.ghCli.gh.pr = { ...retargeted.ghCli.gh.pr, baseRefName: "release/2" };
  await assert.rejects(retargeted.workflow.startMerge(retargeted.gateway, retargeted.task.id, CONFIRMED), /Changed since you confirmed\. Confirm again\./);
  assert.ok(!retargeted.ghCli.calls.some((c) => c.args[1] === "merge"), "gh pr merge never ran");

  const squashOnly = await reachTestWithOpenPr();
  squashOnly.ghCli.gh.repo = { mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: true };
  await assert.rejects(squashOnly.workflow.startMerge(squashOnly.gateway, squashOnly.task.id, CONFIRMED), /Changed since you confirmed\. Confirm again\./);
  assert.ok(!squashOnly.ghCli.calls.some((c) => c.args[1] === "merge"), "gh pr merge never ran");
  assert.equal(squashOnly.store.getTask(squashOnly.task.id).stepId, "test");
});

test("a PR lookup that started before Merge PR doesn't put the merged PR back to open", async () => {
  const ctx = await reachTestWithOpenPr();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  ctx.github.result = async () => {
    await gate;
    return found("open");
  };
  const lookup = ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  ctx.github.result = found("merged");
  await ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED);
  release();
  await lookup;
  assert.equal(ctx.store.getTask(ctx.task.id).pr?.state, "merged");
  assert.ok(!ctx.store.events(ctx.task.id).some((e) => e.summary === "PR #42 reopened"));
});

test("after Merge PR, Deploy's entry runs: a project that defines nothing for Deploy reaches Done", async () => {
  const ctx = await reachTestWithOpenPr({ deploys: false });
  const task = await ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED);
  assert.equal(task.stepId, DONE.id);
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Deploy skipped: repo defines no deploy prompt or deploy command"));
});

test("a refused merge keeps the task in Tests & QA, notes the first line and throws gh's words", async () => {
  const ctx = await reachTestWithOpenPr();
  ctx.ghCli.gh.mergeError = execError({ code: 1, stderr: "Head branch was modified. Review and try the merge again.\nsecond line\n" });
  await assert.rejects(ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED), { message: "Head branch was modified. Review and try the merge again.\nsecond line" });
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.stepId, "test");
  assert.equal(task.pr?.state, "open");
  assert.equal(ctx.store.events(ctx.task.id)[0]!.summary, "Merge failed: Head branch was modified. Review and try the merge again.");
  assert.deepEqual(ctx.deletions, [], "a refused merge deletes nothing");
});

test("Merge PR is refused when the task moved while gh was asked, and nothing merges", async () => {
  const ctx = await reachTestWithOpenPr();
  let release!: () => void;
  ctx.ghCli.gh.repoGate = new Promise((resolve) => (release = resolve));
  const merging = ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: false, runAutomation: false });
  release();
  await assert.rejects(merging, /Build has no Merge PR/);
  assert.ok(!ctx.ghCli.calls.some((c) => c.args[1] === "merge"), "gh pr merge never ran");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
});

test("a second Merge PR while one runs is refused", async () => {
  const ctx = await reachTestWithOpenPr();
  let release!: () => void;
  ctx.ghCli.gh.mergeGate = new Promise((resolve) => (release = resolve));
  const first = ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED);
  await assert.rejects(ctx.workflow.startMerge(ctx.gateway, ctx.task.id, CONFIRMED), /already merging/);
  release();
  assert.equal((await first).stepId, "deploy");
  assert.equal(ctx.ghCli.calls.filter((c) => c.args[1] === "merge").length, 1);
});

test("a task moves to another track's Backlog, and the timeline names both tracks", async () => {
  const { workflow, gateway, task, store, created } = setup("feature");
  const moved = await workflow.move(gateway, task.id, "backlog", { trackId: "quick", stopRunning: true, runAutomation: true });
  assert.equal(moved.trackId, "quick");
  assert.equal(moved.stepId, "backlog");
  assert.equal(created.length, 0);
  assert.equal(store.events(task.id)[0]!.summary, "Moved by you: Feature · Backlog → Quick fix · Backlog");
});

test("moving to another track's agent step starts that track's agent", async () => {
  const { workflow, gateway, task, created } = setup("feature");
  const moved = await workflow.move(gateway, task.id, "build", { trackId: "quick", stopRunning: true, runAutomation: true });
  assert.equal(moved.trackId, "quick");
  assert.equal(created.length, 1);
  assert.equal(created[0]!.stepId, "build");
});

test("moving tracks stops the agent running in the step being left, even into a step with the same id", async () => {
  const ctx = setup("loop", loopTracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  const agentId = ctx.created[0]!.agentId;
  const moved = await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { trackId: "feature", stopRunning: true, runAutomation: false });
  assert.equal(moved.trackId, "feature");
  assert.deepEqual(ctx.stopped, [agentId]);
});

test("moving tracks lifts a pending approval", async () => {
  const { workflow, gateway, task, store } = setup("small", oneStepTracks);
  await workflow.move(gateway, task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec" });
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  assert.equal(store.getTask(task.id).gate, "approval");
  const moved = await workflow.move(gateway, task.id, "backlog", { trackId: "bugfix", stopRunning: true, runAutomation: false });
  assert.equal(moved.gate, null);
  assert.equal(moved.trackId, "bugfix");
});

test("a move to a step the target track doesn't have changes nothing", async () => {
  const { workflow, gateway, task, store } = setup("feature");
  await assert.rejects(workflow.move(gateway, task.id, "define", { trackId: "quick", stopRunning: true, runAutomation: true }), /Step define is not in track quick/);
  await assert.rejects(workflow.move(gateway, task.id, "backlog", { trackId: "nope", stopRunning: true, runAutomation: true }), /Unknown track: nope/);
  assert.equal(store.getTask(task.id).trackId, "feature");
});

// --- QA: its own agent step between Review and Tests & QA (ADR 0006) ---

/** A Feature task whose Review has converged, with a project that has a qa command: QA is recording. */
async function reachQa() {
  const ctx = await reachReview({ trackId: "feature", branch: "release/2", commands: QA_COMMANDS });
  await finish(ctx, "done", "Converged.\n\nHow to test:\n1. Open the importer", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "qa");
  return { ...ctx, build: ctx.created.find((c) => c.stepId === "build")!.agentId };
}

test("Review's done enters QA, whose agent records from Review's report, round 1, with the project's qa command", async () => {
  const ctx = await reachQa();
  const qa = ctx.created.at(-1)!;
  assert.equal(qa.stepId, "qa");
  assert.equal(qa.title, "FEAT-1 · Playlist import · QA");
  assert.equal(ctx.store.agent(qa.agentId)!.role, "step");
  assert.match(qa.prompt, /^You are the QA agent of this task's QA step/);
  assert.match(qa.prompt, /The previous step reported this[\s\S]*\n\nConverged\.\n\nHow to test:\n1\. Open the importer\n\n/);
  assert.match(qa.prompt, /This is QA round 1\./);
  assert.match(qa.prompt, /\(none: this is the first round/);
  assert.ok(qa.prompt.includes("- Start command (run it in the worktree): `npm run dev -- --port 51234`"));
  assert.ok(qa.prompt.includes("- URL to open once the app answers: http://127.0.0.1:51234/"));
  assert.match(qa.prompt, /Where each outcome sends the task: done → Tests & QA; issues → back to Build; question and blocked → stay here for the developer\.$/);
  assert.deepEqual([ctx.store.getTask(ctx.task.id).ball.state], ["working"]);
});

test("QA's done enters Tests & QA, which starts nothing and shows QA's video and steps", async () => {
  const ctx = await reachQa();
  const before = ctx.created.length;
  const report = "[QA video, round 1.webm](attachment:QA%20video%2C%20round%201.webm)\n\n1. Open the importer";
  await finish(ctx, "done", report, "q1");
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.stepId, "test");
  assert.equal(ctx.created.length, before, "nothing started in Tests & QA");
  assert.deepEqual([task.ball.state, task.ball.reason, task.ball.message], ["needs_me", "Ready for you: Tests & QA", report]);
});

test("QA's issues send the task back to Build's session, counting toward Build's visit cap", async () => {
  const ctx = await reachQa();
  const visits = ctx.store.stepVisits(ctx.task.id, "build");
  await finish(ctx, "issues", "The importer shows an error on step 2\n1. Open the importer", "q1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  const sent = ctx.sent.at(-1)!;
  assert.equal(sent.agentId, ctx.build);
  assert.match(sent.text, /^## Sent back from QA\n\nQA sent the task back to you\. Its reason and notes:\n\nThe importer shows an error on step 2/);
  assert.equal(ctx.store.stepVisits(ctx.task.id, "build"), visits + 1);
});

test("without a qa command QA is skipped with a note, no agent starts, and the task enters Tests & QA", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  const before = ctx.created.length;
  await finish(ctx, "done", "Converged", "r1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  assert.equal(ctx.created.length, before);
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  assert.ok(summaries.includes("QA skipped: this project defines no qa command; add one to .paseo/multitrack.yaml"), summaries.join("\n"));
});

test("a QA lookup that fails reads as a project file that doesn't read: QA isn't skipped, and its agent doesn't start", async () => {
  const store = new Store(new DatabaseSync(":memory:"), builtinPromptedTracks);
  const workflow = new Workflow(store, builtinPromptedTracks, undefined, { project: async () => { throw new Error("settings unreadable"); } });
  const { gateway, created } = fakeGateway();
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  await workflow.move(gateway, task.id, "qa", { stopRunning: true, runAutomation: true });
  assert.equal(created.length, 0);
  assert.equal(store.getTask(task.id).stepId, "qa");
  assert.equal(store.events(task.id)[0]?.summary, "Couldn't start the QA agent: .paseo/multitrack.yaml doesn't read: settings unreadable");
});

test("with Skip Review, Request changes from Tests & QA goes Build → QA → Tests & QA; without it, through Review", async () => {
  const skip = await reachTest({ qa: true });
  await skip.workflow.requestChanges(skip.gateway, skip.task.id, "Pager skips the last page\nRepro: 21 items");
  await finish(skip, "done", "Fixed the pager", "c1");
  assert.equal(skip.store.getTask(skip.task.id).stepId, "qa");
  const qa = skip.created.at(-1)!;
  assert.match(qa.prompt, /This is QA round 2\./);
  assert.match(qa.prompt, /The previous step reported this[\s\S]*Fixed the pager/);
  assert.match(qa.prompt, /Pager skips the last page\nRepro: 21 items/);
  await finish(skip, "done", "Video 2", "q2");
  assert.equal(skip.store.getTask(skip.task.id).stepId, "test");
  assert.equal(skip.created.filter((c) => c.stepId === "review").length, 1, "Review didn't run again");

  const through = await reachTest({ qa: true });
  await through.workflow.requestChanges(through.gateway, through.task.id, "Pager skips the last page", { skipReview: false });
  await finish(through, "done", "Fixed the pager", "c1");
  assert.equal(through.store.getTask(through.task.id).stepId, "review");
  await finish(through, "done", "Converged again", "r2");
  assert.equal(through.store.getTask(through.task.id).stepId, "qa");
  await finish(through, "done", "Video 2", "q2");
  assert.equal(through.store.getTask(through.task.id).stepId, "test");
});

test("every Request changes round records again past the visit cap, each with only its own feedback", async () => {
  const ctx = await reachTest({ qa: true });
  for (let round = 2; round <= 5; round++) {
    await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, `Round ${round}: pager skips the last page`);
    await finish(ctx, "done", `Fixed round ${round}`, `c${round}`);
    const qa = ctx.created.at(-1)!;
    assert.equal(qa.stepId, "qa", `round ${round}`);
    assert.match(qa.prompt, new RegExp(`This is QA round ${round}\\.`));
    assert.match(qa.prompt, new RegExp(`Round ${round}: pager skips the last page`));
    assert.doesNotMatch(qa.prompt, new RegExp(`Round ${round - 1}:`), "only the feedback since the last recording");
    await finish(ctx, "done", `Video ${round}`, `q${round}`);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test", `round ${round}`);
  }
  assert.doesNotMatch(ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"), /Stopped looping/);
});

test("a manual move into Tests & QA without automation shows the newest done report", async () => {
  const ctx = await reachReview({ trackId: "feature" });
  await finish(ctx, "question", "Keep the old import path?", "r1");
  const before = ctx.created.length;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: true, runAutomation: false });
  assert.equal(ctx.created.length, before);
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.ball.reason, task.ball.message], ["Ready for you: Tests & QA", "Implemented"]);
});

test("QA starts with its own agent settings", async () => {
  const cheapQa = trackSource<PromptedTrack>(
    BUILTIN_PROMPTED_TRACKS.map((t) => (t.id !== "feature" ? t : { ...t, steps: t.steps.map((c) => (c.id === "qa" ? { ...c, agentSettings: { provider: "claude", model: "haiku" } } : c)) })),
  );
  const ctx = await reachReview({ trackId: "feature", tracks: cheapQa, commands: QA_COMMANDS });
  await finish(ctx, "done", "Converged", "r1");
  assert.deepEqual(ctx.created.at(-1)!.agent, { own: { provider: "claude", model: "haiku" } });
});

// --- Step hooks (decision 49): agents started beside a step's own work ---

const hookedTracks = trackSource<PromptedTrack>([
  parseTrack({
    id: "hooked",
    name: "Hooked",
    steps: [
      { id: "build", name: "Build", exit: "auto", prompt: "Build it" },
      { id: "check", name: "Check", exit: "human", changes: "build", routes: { done: "build" }, before: [{ agent: "Look", prompt: "Look at {outcome.build}, round {round}: {feedback}", provider: "claude", model: "haiku" }] },
    ],
  }),
]);

/** A task in Check, whose Look hook agent is working. */
async function reachCheck() {
  const ctx = setup("hooked", hookedTracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  const build = ctx.created.at(-1)!.agentId;
  await finish(ctx, "done", "Built", "b1");
  return { ...ctx, build, look: ctx.created.at(-1)! };
}

test("entering a step starts its hook agent with its own settings; its report never routes", async () => {
  const ctx = await reachCheck();
  const { look } = ctx;
  assert.equal(look.stepId, "check");
  assert.ok(look.title.endsWith(" · Look"), look.title);
  assert.deepEqual(look.agent, { own: { provider: "claude", model: "haiku" } });
  assert.deepEqual([ctx.store.agent(look.agentId)!.role, ctx.store.agent(look.agentId)!.hook], ["hook", "Look"]);
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Look running (1/1)");
  assert.match(look.prompt, /Look at Built, round 1: \(none/);
  assert.match(look.prompt, /Your report never moves the task\.$/);
  ctx.workflow.reportOutcome(look.agentId, { kind: "done", message: "Looks fine" });
  await ctx.workflow.onTurnEnded(ctx.gateway, look.agentId, "l1", completed, null);
  const task = ctx.store.getTask(ctx.task.id);
  // done → build is a backward route, yet a hook's report never sends the task back.
  assert.equal(task.stepId, "check");
  assert.ok(!ctx.sent.some((s) => s.agentId === ctx.build), "nothing sent to Build's session");
  assert.deepEqual([task.ball.reason, task.ball.message], ["Ready for you: Check", "Looks fine"]);
});

test("a hook agent's report survives a chat turn: its hook row and the ball keep showing it", async () => {
  const ctx = await reachCheck();
  const look = ctx.look.agentId;
  ctx.workflow.reportOutcome(look, { kind: "done", message: "Looks fine" });
  await ctx.workflow.onTurnEnded(ctx.gateway, look, "l1", completed, null);
  ctx.workflow.onTurnStarted(look, "l2");
  await ctx.workflow.onTurnEnded(ctx.gateway, look, "l2", completed, "Answer to your question.");
  assert.deepEqual(ctx.store.agent(look)?.report, { kind: "done", message: "Looks fine" });
  const [row] = ctx.store.taskHooks(ctx.task.id);
  assert.deepEqual([row?.state, row?.detail], ["done", "Looks fine"]);
  const { ball } = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([ball.reason, ball.message], ["Ready for you: Check", "Looks fine"]);
});

test("Done with waits while a hook agent works, and goes ahead once it reports done", async () => {
  const ctx = await reachCheck();
  await assert.rejects(ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id), { message: "Check's hooks haven't finished: Retry or Skip them first" });
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "check");
  assert.equal(ctx.stopped.length, 0);

  ctx.workflow.reportOutcome(ctx.look.agentId, { kind: "done", message: "Fine" });
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.look.agentId, "l1", completed, null);
  await ctx.workflow.completeHumanStep(ctx.gateway, ctx.task.id);
  assert.ok(!ctx.stopped.includes(ctx.look.agentId));
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
});

test("Request changes stops a hook agent still working, and its next session gets round 2 and the feedback", async () => {
  const ctx = await reachCheck();
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  assert.deepEqual(ctx.stopped, [ctx.look.agentId]);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  await ctx.workflow.onTurnEnded(ctx.gateway, ctx.look.agentId, "l1", { kind: "canceled" }, null);
  await finish(ctx, "done", "Fixed", "b2");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "check");
  assert.match(ctx.created.at(-1)!.prompt, /round 2: Pager skips the last page/);
});

test("a manual move into a step runs its hook only with automation", async () => {
  const ctx = setup("hooked", hookedTracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "check", { stopRunning: true, runAutomation: false });
  assert.equal(ctx.created.length, 0);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "check", { stopRunning: true, runAutomation: true });
  assert.equal(ctx.store.agent(ctx.created.at(-1)!.agentId)?.hook, "Look");
});

test("a hook that can't start fails, and the task waits in the step for you", async () => {
  const ctx = setup("hooked", hookedTracks);
  ctx.gateway.createAgent = async () => {
    throw new Error("no provider");
  };
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "check", { stopRunning: true, runAutomation: true });
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.stepId, "check");
  assert.equal(ctx.store.events(ctx.task.id)[0]?.summary, "Look failed: couldn't start the agent: no provider");
  assert.deepEqual([task.wrapup?.state, task.wrapup?.detail], ["failed", "couldn't start the agent: no provider"]);
});

/** A Build agent that stopped with a `question` outcome listing these questions. */
function askingSetup() {
  const ctx = setup();
  const questions = [
    { text: "Which DB?", recommended: "Postgres", options: [{ label: "SQLite", description: null }, { label: "Postgres", description: null }] },
    { text: "Keep the old API?", recommended: null, options: [] },
    { text: "Anything else?", recommended: null, options: [{ label: "Discuss", description: null }] },
  ];
  ctx.store.moveTask(ctx.task.id, "build");
  ctx.store.attachAgent({ taskId: ctx.task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  ctx.store.setOutcome("a1", { kind: "question", message: "Three things.", questions });
  ctx.store.setAgentState("a1", "finished", { summary: "Agent finished", dedupeKey: "a1:t1" });
  return { ...ctx, questions };
}

test("answering an outcome's questions sends one reply to the agent that asked, and puts it back to work", async () => {
  const { workflow, gateway, store, task, sent, questions } = askingSetup();
  const answers = [{ choices: ["Postgres"], text: "" }, { choices: [], text: "" }, { choices: ["Discuss"], text: "the naming" }];
  const answered = await workflow.answerQuestions(gateway, task.id, questions, answers);
  const reply = "Answers to your questions:\n1. Postgres\n3. Discuss: the naming";
  assert.deepEqual(sent, [{ agentId: "a1", text: reply }]);
  assert.equal(answered.ball.state, "working");
  assert.deepEqual(answered.ball.questions, []);
  assert.equal(store.agent("a1")!.outcome, null);
  const event = store.events(task.id)[0]!;
  assert.deepEqual([event.kind, event.summary, event.detail], ["reply", "Answered 2 questions", reply]);
});

test("a reply to questions the agent no longer waits on is refused, and nothing is sent", async () => {
  const stale = /The agent isn't waiting on these questions anymore/;
  const answers = [{ choices: [], text: "Yes" }];
  {
    const { workflow, gateway, task, sent, questions } = askingSetup();
    await assert.rejects(workflow.answerQuestions(gateway, task.id, questions.slice(1), answers), stale, "other questions");
    assert.deepEqual(sent, []);
  }
  {
    const { workflow, gateway, store, task, sent, questions } = askingSetup();
    store.setAgentState("a1", "working");
    await assert.rejects(workflow.answerQuestions(gateway, task.id, questions, answers), stale, "the agent is working again");
    store.setOutcome("a1", null);
    store.setAgentState("a1", "finished");
    await assert.rejects(workflow.answerQuestions(gateway, task.id, questions, answers), stale, "no questions");
    assert.deepEqual(sent, []);
  }
  {
    const { workflow, gateway, task, sent, questions } = askingSetup();
    await assert.rejects(workflow.answerQuestions(gateway, task.id, questions, [{ choices: [], text: " " }]), /Answer at least one question/);
    assert.deepEqual(sent, []);
  }
});

test("two replies sent at once reach the agent only once", async () => {
  const { workflow, gateway, task, sent, questions } = askingSetup();
  const answers = [{ choices: ["Postgres"], text: "" }];
  const results = await Promise.allSettled([
    workflow.answerQuestions(gateway, task.id, questions, answers),
    workflow.answerQuestions(gateway, task.id, questions, answers),
  ]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected"]);
  assert.equal(sent.length, 1);
});

/** A Build agent waiting on Paseo's interactive question prompt `req_1`. */
function promptSetup() {
  const ctx = setup();
  const questions = [
    { text: "Which DB?", recommended: null, options: [{ label: "SQLite", description: null }, { label: "Postgres", description: null }] },
    { text: "Which checks?", recommended: null, options: [{ label: "Lint", description: null }, { label: "Tests", description: null }], multiSelect: true },
  ];
  ctx.store.moveTask(ctx.task.id, "build");
  ctx.store.attachAgent({ taskId: ctx.task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  ctx.store.setAgentState("a1", "permission", { summary: "Agent asked a question", wait: { kind: "question", message: null, questions, prompt: { requestId: "req_1", headers: ["DB", "Checks"] } } });
  return { ...ctx, questions };
}

test("answering a prompt's questions answers the prompt, keyed by header, and puts the agent back to work", async () => {
  const { workflow, gateway, store, task, sent, questions } = promptSetup();
  const prompts: unknown[] = [];
  gateway.answerPrompt = async (agentId, requestId, answers) => (prompts.push({ agentId, requestId, answers }), true);
  const answered = await workflow.answerQuestions(gateway, task.id, questions, [{ choices: ["Postgres"], text: "for now" }, { choices: ["Lint", "Tests"], text: "" }]);
  assert.deepEqual(prompts, [{ agentId: "a1", requestId: "req_1", answers: { DB: "Postgres: for now", Checks: "Lint, Tests" } }]);
  assert.deepEqual(sent, [], "no message");
  assert.equal(answered.ball.state, "working");
  assert.equal(store.events(task.id)[0]!.summary, "Answered the question prompt");
});

test("a prompt takes an answer to every question, and one answered in the session meanwhile is stale", async () => {
  const { workflow, gateway, task, questions } = promptSetup();
  let asked = 0;
  gateway.answerPrompt = async () => (asked++, false);
  await assert.rejects(workflow.answerQuestions(gateway, task.id, questions, [{ choices: ["Postgres"], text: "" }, { choices: [], text: "" }]), /Answer every question/);
  assert.equal(asked, 0);
  await assert.rejects(workflow.answerQuestions(gateway, task.id, questions, [{ choices: ["Postgres"], text: "" }, { choices: ["Lint"], text: "" }]), /The agent isn't waiting on these questions anymore/);
  assert.equal(asked, 1);
});

const REPLY = [{ choices: ["Postgres"], text: "" }, { choices: [], text: "" }, { choices: [], text: "" }];
const replyNoted = (store: Store, taskId: string) => store.events(taskId).find((e) => e.kind === "reply")?.summary;

test("a new request recorded while a free-text reply was being sent stays the agent's wait", async () => {
  const { workflow, gateway, store, task, questions } = askingSetup();
  const newer = { requestId: "req_2", tool: "Bash", summary: "ls", actions: [] };
  gateway.send = async () => void store.setAgentState("a1", "permission", { summary: "Agent asked for permission", wait: { kind: "permission", message: null, questions: [], request: newer } });
  const answered = await workflow.answerQuestions(gateway, task.id, questions, REPLY);
  assert.equal(answered.ball.request?.requestId, "req_2");
  assert.equal(store.agent("a1")?.state, "permission");
  assert.equal(replyNoted(store, task.id), "Answered 1 question");
});

test("a turn that ended while a free-text reply was being sent stays ended, with its report", async () => {
  const { workflow, gateway, store, task, questions } = askingSetup();
  gateway.send = async () => {
    store.setOutcome("a1", { kind: "done", message: "All set." });
    store.setAgentState("a1", "finished", { summary: "Agent finished", dedupeKey: "a1:t2" });
  };
  await workflow.answerQuestions(gateway, task.id, questions, REPLY);
  assert.equal(store.agent("a1")?.state, "finished");
  assert.equal(store.agent("a1")?.outcome?.message, "All set.", "the newer report isn't marked stale");
  assert.equal(replyNoted(store, task.id), "Answered 1 question");
});

test("a turn that started while a free-text reply was being sent leaves the agent working with its report stale", async () => {
  const { workflow, gateway, store, task, questions } = askingSetup();
  gateway.send = async () => workflow.onTurnStarted("a1", "t2");
  const answered = await workflow.answerQuestions(gateway, task.id, questions, REPLY);
  assert.equal(store.agent("a1")?.state, "working");
  assert.equal(store.agent("a1")?.outcome, null);
  assert.deepEqual(answered.ball.questions, []);
  assert.equal(replyNoted(store, task.id), "Answered 1 question");
});

test("a newer request recorded while the prompt's answer awaited Paseo stays the agent's wait", async () => {
  const { workflow, gateway, store, task, questions } = promptSetup();
  const newer = { requestId: "req_2", tool: "Bash", summary: "ls", actions: [] };
  gateway.answerPrompt = async () => (store.setAgentState("a1", "permission", { summary: "Agent asked for permission", wait: { kind: "permission", message: null, questions: [], request: newer } }), true);
  const answered = await workflow.answerQuestions(gateway, task.id, questions, [{ choices: ["Postgres"], text: "" }, { choices: ["Lint"], text: "" }]);
  assert.equal(answered.ball.request?.requestId, "req_2");
  assert.equal(store.events(task.id).find((e) => e.kind === "reply")?.summary, "Answered the question prompt", "the answer is still noted");
});

test("a turn that ended while the prompt's answer awaited Paseo isn't put back to working", async () => {
  const { workflow, gateway, store, task, questions } = promptSetup();
  gateway.answerPrompt = async () => (store.setAgentState("a1", "finished"), true);
  await workflow.answerQuestions(gateway, task.id, questions, [{ choices: ["Postgres"], text: "" }, { choices: ["Lint"], text: "" }]);
  assert.equal(store.agent("a1")?.state, "finished");
});

/** A Build agent waiting on Paseo's permission request `req_1` (or plan approval) `Bash · npm test`, recording the responses sent. */
function requestSetup(kind: "permission" | "plan" = "permission", actions: RequestAction[] = []) {
  const ctx = setup();
  ctx.store.moveTask(ctx.task.id, "build");
  ctx.store.attachAgent({ taskId: ctx.task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  const request = { requestId: "req_1", tool: kind === "plan" ? "ExitPlanMode" : "Bash", summary: kind === "plan" ? null : "npm test", actions };
  ctx.store.setAgentState("a1", "permission", { summary: "Agent asked for permission", wait: { kind, message: kind === "plan" ? "1. Do it" : null, questions: [], request } });
  const responses: { agentId: string; requestId: string; response: unknown }[] = [];
  ctx.gateway.respondToPermission = async (agentId, requestId, response) => (responses.push({ agentId, requestId, response }), true);
  return { ...ctx, responses };
}

const STALE_REQUEST = { message: "This request was already answered or withdrawn." };
const replies = (store: Store, taskId: string) => store.events(taskId).filter((e) => e.kind === "reply");

test("a cut request's flag survives the store and reaches the ball", () => {
  const { store, task } = requestSetup();
  store.setAgentState("a1", "permission", { wait: { kind: "permission", message: null, questions: [], request: { requestId: "req_2", tool: "Bash", summary: "x", cut: true, actions: [] } } });
  assert.equal(store.getTask(task.id).ball.request?.cut, true);
});

test("the timeline's note about an answer stays one short line, however long the request", async () => {
  const { workflow, gateway, store, task } = requestSetup();
  store.setAgentState("a1", "permission", { wait: { kind: "permission", message: null, questions: [], request: { requestId: "req_2", tool: "Bash", summary: `echo ok\n${"x".repeat(500)}`, actions: [] } } });
  await workflow.respondPermission(gateway, task.id, "req_2", "deny");
  const { summary } = replies(store, task.id)[0]!;
  assert.ok(summary.startsWith("Denied: Bash · echo ok ⏎ xxx"));
  assert.ok(summary.endsWith("…"));
  assert.ok(!summary.includes("\n"));
  assert.ok(summary.length <= 130, `was ${summary.length}`);
});

/** `requestSetup`, with the waiting request recorded as a cut request. */
function cutRequestSetup(actions: RequestAction[] = []) {
  const ctx = requestSetup("permission", actions);
  ctx.store.setAgentState("a1", "permission", { wait: { kind: "permission", message: null, questions: [], request: { requestId: "req_1", tool: "Bash", summary: "x".repeat(8000), cut: true, actions } } });
  return ctx;
}

const CHOICES: RequestAction[] = [
  { id: "once", label: "Allow once", behavior: "allow" },
  { id: "no", label: "No", behavior: "deny" },
];

test("a cut request can't be allowed: nothing reaches Paseo and the agent keeps waiting", async () => {
  const { workflow, gateway, store, task, responses } = cutRequestSetup();
  await assert.rejects(workflow.respondPermission(gateway, task.id, "req_1", "allow"), { message: "This request is too long to allow here. Answer it in the session." });
  assert.deepEqual(responses, []);
  assert.equal(store.agent("a1")?.state, "permission");
  assert.equal(store.getTask(task.id).ball.request?.requestId, "req_1");
});

test("a cut request refuses a provider's allowing choice too", async () => {
  const { workflow, gateway, task, responses } = cutRequestSetup(CHOICES);
  await assert.rejects(workflow.respondPermission(gateway, task.id, "req_1", { actionId: "once" }), { message: "This request is too long to allow here. Answer it in the session." });
  assert.deepEqual(responses, []);
});

test("a cut request can still be denied, by Deny or a refusing choice", async () => {
  const plain = cutRequestSetup();
  await plain.workflow.respondPermission(plain.gateway, plain.task.id, "req_1", "deny");
  assert.deepEqual(plain.responses, [{ agentId: "a1", requestId: "req_1", response: { behavior: "deny" } }]);
  const choices = cutRequestSetup(CHOICES);
  await choices.workflow.respondPermission(choices.gateway, choices.task.id, "req_1", { actionId: "no" });
  assert.deepEqual(choices.responses, [{ agentId: "a1", requestId: "req_1", response: { behavior: "deny", selectedActionId: "no" } }]);
});

test("a newer request recorded while the answer awaited Paseo stays the agent's wait", async () => {
  const { workflow, gateway, store, task } = requestSetup();
  const newer = { requestId: "req_2", tool: "Bash", summary: "ls", actions: [] };
  gateway.respondToPermission = async () => (store.setAgentState("a1", "permission", { summary: "Agent asked for permission", wait: { kind: "permission", message: null, questions: [], request: newer } }), true);
  const answered = await workflow.respondPermission(gateway, task.id, "req_1", "allow");
  assert.equal(answered.ball.request?.requestId, "req_2");
  assert.equal(replies(store, task.id)[0]!.summary, "Allowed: Bash · npm test", "the answer is still noted");
});

test("a newer request the reconciler recorded without a state change stays the agent's wait", async () => {
  const { workflow, gateway, store, task } = requestSetup();
  const newer = { requestId: "req_2", tool: "Bash", summary: "ls", actions: [] };
  gateway.respondToPermission = async () => (store.setAgentState("a1", "permission", { wait: { kind: "permission", message: null, questions: [], request: newer } }), true);
  assert.equal((await workflow.respondPermission(gateway, task.id, "req_1", "allow")).ball.request?.requestId, "req_2");
});

test("a turn that ended while the answer awaited Paseo isn't put back to working", async () => {
  const { workflow, gateway, store, task } = requestSetup();
  gateway.respondToPermission = async () => (store.setAgentState("a1", "finished"), true);
  await workflow.respondPermission(gateway, task.id, "req_1", "allow");
  assert.equal(store.agent("a1")?.state, "finished");
});

test("Allow answers the shown permission request, puts the agent back to work and notes it", async () => {
  const { workflow, gateway, store, task, responses } = requestSetup();
  const answered = await workflow.respondPermission(gateway, task.id, "req_1", "allow");
  assert.deepEqual(responses, [{ agentId: "a1", requestId: "req_1", response: { behavior: "allow" } }]);
  assert.equal(answered.ball.state, "working");
  assert.equal(replies(store, task.id)[0]!.summary, "Allowed: Bash · npm test");
});

test("Deny is a plain deny, with no message and no interrupt", async () => {
  const { workflow, gateway, store, task, responses } = requestSetup();
  await workflow.respondPermission(gateway, task.id, "req_1", "deny", "a note a permission ignores");
  assert.deepEqual(responses, [{ agentId: "a1", requestId: "req_1", response: { behavior: "deny" } }]);
  assert.equal(replies(store, task.id)[0]!.summary, "Denied: Bash · npm test");
});

test("Approve plan allows the plan and notes it", async () => {
  const { workflow, gateway, store, task, responses } = requestSetup("plan");
  await workflow.respondPermission(gateway, task.id, "req_1", "allow");
  assert.deepEqual(responses.map((r) => r.response), [{ behavior: "allow" }]);
  assert.equal(replies(store, task.id)[0]!.summary, "Approved the plan");
});

test("Keep planning denies the plan with the note as its message, and without one when it's empty", async () => {
  {
    const { workflow, gateway, store, task, responses } = requestSetup("plan");
    await workflow.respondPermission(gateway, task.id, "req_1", "deny", "Split the migration out");
    assert.deepEqual(responses.map((r) => r.response), [{ behavior: "deny", message: "Split the migration out" }]);
    const [note] = replies(store, task.id);
    assert.equal(note!.summary, "Asked to keep planning");
    assert.equal(note!.detail, "Split the migration out");
  }
  {
    const { workflow, gateway, store, task, responses } = requestSetup("plan");
    await workflow.respondPermission(gateway, task.id, "req_1", "deny", "  ");
    assert.deepEqual(responses.map((r) => r.response), [{ behavior: "deny" }]);
    assert.equal(replies(store, task.id)[0]!.detail, null);
  }
});

const PLAN_ACTIONS: RequestAction[] = [
  { id: "implement", label: "Implement", behavior: "allow", variant: "primary" },
  { id: "dismiss", label: "Keep planning", behavior: "deny", variant: "danger" },
];

test("a provider's action is sent by its id, with the behavior the tracker recorded, and noted with its label", async () => {
  const { workflow, gateway, store, task, responses } = requestSetup("plan", PLAN_ACTIONS);
  await workflow.respondPermission(gateway, task.id, "req_1", { actionId: "implement" });
  assert.deepEqual(responses.map((r) => r.response), [{ behavior: "allow", selectedActionId: "implement" }]);
  assert.equal(replies(store, task.id)[0]!.summary, "Approved the plan (Implement)");
});

test("a plan's note goes with the provider's deny action", async () => {
  const { workflow, gateway, task, responses } = requestSetup("plan", PLAN_ACTIONS);
  await workflow.respondPermission(gateway, task.id, "req_1", { actionId: "dismiss" }, "Smaller steps");
  assert.deepEqual(responses.map((r) => r.response), [{ behavior: "deny", selectedActionId: "dismiss", message: "Smaller steps" }]);
});

test("an unknown action, a plain answer where the provider offers its own, or an action where it offers none is refused", async () => {
  {
    const { workflow, gateway, task, responses } = requestSetup("plan", PLAN_ACTIONS);
    await assert.rejects(workflow.respondPermission(gateway, task.id, "req_1", { actionId: "approve_everything" }), STALE_REQUEST);
    await assert.rejects(workflow.respondPermission(gateway, task.id, "req_1", "allow"), { message: "Pick one of the agent's choices." });
    assert.deepEqual(responses, []);
  }
  {
    const { workflow, gateway, task, responses } = requestSetup();
    await assert.rejects(workflow.respondPermission(gateway, task.id, "req_1", { actionId: "implement" }), STALE_REQUEST);
    assert.deepEqual(responses, []);
  }
});

test("a provider's action on a permission request is noted by its behavior", async () => {
  const { workflow, gateway, store, task } = requestSetup("permission", [{ id: "once", label: "Allow once", behavior: "allow" }]);
  await workflow.respondPermission(gateway, task.id, "req_1", { actionId: "once" });
  assert.equal(replies(store, task.id)[0]!.summary, "Allowed: Bash · npm test (Allow once)");
});

test("a request other than the one shown, or one answered meanwhile, is refused as stale", async () => {
  {
    const { workflow, gateway, task, responses } = requestSetup();
    await assert.rejects(workflow.respondPermission(gateway, task.id, "req_0", "allow"), STALE_REQUEST);
    assert.deepEqual(responses, []);
  }
  {
    const { workflow, gateway, store, task, responses } = requestSetup();
    store.setAgentState("a1", "working");
    await assert.rejects(workflow.respondPermission(gateway, task.id, "req_1", "allow"), STALE_REQUEST, "no longer waiting");
    assert.deepEqual(responses, []);
  }
  {
    const { workflow, gateway, store, task } = requestSetup();
    gateway.respondToPermission = async () => false;
    await assert.rejects(workflow.respondPermission(gateway, task.id, "req_1", "allow"), STALE_REQUEST, "answered in the session");
    assert.equal(store.getTask(task.id).ball.state, "needs_me");
    assert.deepEqual(replies(store, task.id), []);
  }
});

test("two answers sent at once reach the agent only once", async () => {
  const { workflow, gateway, task, responses } = requestSetup();
  const results = await Promise.allSettled([workflow.respondPermission(gateway, task.id, "req_1", "allow"), workflow.respondPermission(gateway, task.id, "req_1", "deny")]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected"]);
  assert.equal(responses.length, 1);
});

/**
 * A Paseo whose agents report `status` (a turn that ended while the tracker was down) and this tail
 * of their timeline, with no turn_ended event. The reconciler is wired as in index.server.ts.
 */
function missedTurnEnd(ctx: ReturnType<typeof setup>) {
  const paseo = {
    status: "idle",
    lastError: undefined as string | undefined,
    /** Shells the agent left running; undefined when the snapshot has none. */
    backgroundWork: undefined as { count: number } | undefined,
    entries: [] as { item: { type: string; text?: string }; turnId?: string }[],
    /** Runs while the reconciler reads the timeline, after it read the agent's status. */
    onRefetch: undefined as (() => void) | undefined,
  };
  const api = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent: { status: paseo.status, lastError: paseo.lastError, backgroundWork: paseo.backgroundWork } }),
        timeline: {
          refetch: async () => {
            paseo.onRefetch?.();
            return { entries: paseo.entries };
          },
        },
      }),
    },
  } as unknown as Parameters<ReturnType<typeof createReconciler>>[0];
  const reconciler = createReconciler(ctx.store, 0, undefined, async (_paseo, agentId, turn) => ctx.workflow.onMissedTurnEnd(ctx.gateway, agentId, turn));
  return { paseo, reconcile: () => reconciler(api) };
}

const agentStateEvents = (store: Store, taskId: string) => store.events(taskId).filter((e) => e.kind === "agent_state").map((e) => e.summary);

test("a Build turn that ended while the tracker was down routes on the next reconcile, from its report", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Implemented" });
  await missedTurnEnd(ctx).reconcile();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(ctx.created.at(-1)!.stepId, "review");
  assert.deepEqual(agentStateEvents(ctx.store, ctx.task.id), ["Agent finished"]);
});

test("a missed turn end with no report routes on the marker in the turn's last message", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  const { paseo, reconcile } = missedTurnEnd(ctx);
  paseo.entries = [
    { item: { type: "assistant_message", text: "Old turn.\n[[outcome: blocked]]" }, turnId: "t0" },
    { item: { type: "user_message", text: "Build it" }, turnId: "t1" },
    { item: { type: "assistant_message", text: "All done.\n[[outcome: done]]\nImplemented" }, turnId: "t1" },
  ];
  await reconcile();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(ctx.store.agent(agentId)!.lastMessage, "All done.\n[[outcome: done]]\nImplemented");
});

test("a missed turn end's marker comes from that turn only, not an earlier one", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  const { paseo, reconcile } = missedTurnEnd(ctx);
  paseo.entries = [
    { item: { type: "assistant_message", text: "[[outcome: done]]" }, turnId: "t0" },
    { item: { type: "tool_call" }, turnId: "t1" },
  ];
  await reconcile();
  const after = ctx.store.getTask(ctx.task.id);
  assert.equal(after.stepId, "build");
  assert.equal(ctx.store.agent(agentId)!.state, "finished");
  assert.equal(after.ball.reason, "Agent finished, your turn");
});

test("a missed turn end in an approve step holds the task at the gate", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "The plan" });
  await missedTurnEnd(ctx).reconcile();
  const after = ctx.store.getTask(ctx.task.id);
  assert.equal(after.stepId, "plan");
  assert.equal(after.gate, "approval");
});

/**
 * A reconciler whose read of Paseo can be held open (`paseo.during` runs before it answers), to replay a turn_ended
 * that lands while the reconciler waits on Paseo (BUG-183 A).
 */
function racingReconciler(ctx: ReturnType<typeof setup>) {
  const paseo = {
    status: "running",
    during: null as null | (() => Promise<void>),
    entries: [{ item: { type: "assistant_message", text: "The plan" }, turnId: "t1" }] as { item: { type: string; text?: string }; turnId?: string }[],
  };
  const api = {
    agents: {
      ref: () => ({
        refresh: async () => {
          const status = paseo.status;
          await paseo.during?.();
          return { agent: { status } };
        },
        timeline: { refetch: async () => ({ entries: paseo.entries }) },
      }),
    },
  } as unknown as Parameters<ReturnType<typeof createReconciler>>[0];
  const reconciler = createReconciler(ctx.store, 0, undefined, async (_paseo, agentId, turn) => ctx.workflow.onMissedTurnEnd(ctx.gateway, agentId, turn));
  return { paseo, reconcile: () => reconciler(api) };
}

async function planTurnStarted(ctx: ReturnType<typeof setup>) {
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.onTurnStarted(agentId, "t1");
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "The plan" });
  return agentId;
}

test("a turn_ended that lands while the reconciler reads Paseo isn't undone by the stale read", async () => {
  const ctx = setup();
  const agentId = await planTurnStarted(ctx);
  const { paseo, reconcile } = racingReconciler(ctx);
  paseo.during = () => ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, "The plan");
  await reconcile();
  assert.equal(ctx.store.agent(agentId)!.state, "finished");
  paseo.during = null;
  paseo.status = "idle";
  await reconcile();
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(ctx.store.agent(agentId)!.state, "finished");
  assert.equal(task.gate, "approval");
  assert.equal(task.ball.reason, "Plan ready for approval");
  assert.doesNotThrow(() => ctx.store.archiveTask(ctx.task.id, "you"));
});

test("a session left working after its turn's end was applied is set finished once Paseo has been idle past the grace period", async () => {
  const ctx = setup();
  const agentId = await planTurnStarted(ctx);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, "The plan");
  // What the stale read used to write, on trackers that ran before the fix.
  ctx.store.setAgentState(agentId, "working");
  const { paseo, reconcile } = racingReconciler(ctx);
  paseo.status = "idle";
  const created = ctx.created.length;
  ctx.advance(61_000);
  await reconcile();
  assert.equal(ctx.store.agent(agentId)!.state, "finished");
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Plan ready for approval");
  assert.equal(ctx.created.length, created, "not routed again");
});

test("a session just answered stays working while Paseo still shows the ended turn", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.onTurnStarted(agentId, "t1");
  const questions = [{ text: "Which DB?", recommended: null, options: [] }];
  ctx.workflow.reportOutcome(agentId, { kind: "question", message: "One thing.", questions });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, "One thing.");
  await ctx.workflow.answerQuestions(ctx.gateway, ctx.task.id, questions, [{ choices: [], text: "Postgres" }]);
  const { paseo, reconcile } = racingReconciler(ctx);
  paseo.status = "idle";
  ctx.advance(5_000);
  await reconcile();
  assert.equal(ctx.store.agent(agentId)!.state, "working");
});

test("a missed turn end doesn't route a task you moved meanwhile", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Implemented" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "plan", { stopRunning: false, runAutomation: false });
  const started = ctx.created.length;
  await missedTurnEnd(ctx).reconcile();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "plan");
  assert.equal(ctx.created.length, started);
  assert.equal(ctx.store.agent(agentId)!.state, "finished");
});

test("missed failed and stopped turns end as a real turn end leaves them", async () => {
  for (const [status, summary] of [["error", "Agent failed: boom"], ["closed", "Agent was stopped"]] as const) {
    const ctx = setup();
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
    const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
    const { paseo, reconcile } = missedTurnEnd(ctx);
    paseo.status = status;
    paseo.lastError = "boom";
    await reconcile();
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
    assert.equal(ctx.store.agent(agentId)!.state, status === "error" ? "failed" : "canceled");
    assert.deepEqual(agentStateEvents(ctx.store, ctx.task.id), [summary]);
    if (status === "error") assert.equal(ctx.store.agent(agentId)!.lastMessage, "boom");
  }
});

test("a turn end the reconciler applied is never applied again by its late turn_ended", async () => {
  for (const [known, late] of [["t1", "t1"], [null, "t1"], ["t1", null]] as const) {
    const ctx = setup();
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "plan", { stopRunning: true, runAutomation: false });
    const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
    const { paseo, reconcile } = missedTurnEnd(ctx);
    paseo.entries = [{ item: { type: "assistant_message", text: "Plan.\n[[outcome: done]]" }, ...(known ? { turnId: known } : {}) }];
    await reconcile();
    await ctx.workflow.onTurnEnded(ctx.gateway, agentId, late, completed, "Plan.\n[[outcome: done]]");
    assert.deepEqual(agentStateEvents(ctx.store, ctx.task.id), ["Agent finished"], `reconciled ${known}, late ${late}`);
    assert.equal(ctx.store.events(ctx.task.id).filter((e) => e.kind === "outcome").length, 1);
  }
});

// --- An idle agent with background work (BUG-405) ---

/** A Build agent whose turn t1 started; it then ends its turn with `lastText`. */
async function buildTurnStarted(ctx: ReturnType<typeof setup>) {
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.onTurnStarted(agentId, "t1");
  return agentId;
}

test("a completed turn with background work and no report leaves the agent working, and the task isn't waiting on you", async () => {
  const ctx = setup();
  const agentId = await buildTurnStarted(ctx);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, "Started the tests in the background.", true);
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(ctx.store.agent(agentId)!.state, "working");
  assert.equal(task.ball.state, "working");
  assert.equal(task.stepId, "build");
  assert.deepEqual(agentStateEvents(ctx.store, ctx.task.id), ["Waiting on background work", "Agent started working"]);
});

test("a turn that reported routes as today, whatever it left running", async () => {
  for (const reportedBy of ["tool", "marker"] as const) {
    const ctx = setup();
    const agentId = await buildTurnStarted(ctx);
    if (reportedBy === "tool") ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Implemented" });
    await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, reportedBy === "marker" ? "Implemented.\n[[outcome: done]]" : "Implemented.", true);
    assert.equal(ctx.store.agent(agentId)!.state, "finished", reportedBy);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review", reportedBy);
  }
});

test("a held turn end is applied once, by the reconciler, when the background work ends without waking the agent", async () => {
  const ctx = setup();
  const agentId = await buildTurnStarted(ctx);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, "Started the tests in the background.", true);
  const { paseo, reconcile } = missedTurnEnd(ctx);
  paseo.backgroundWork = { count: 1 };
  paseo.entries = [{ item: { type: "assistant_message", text: "Started the tests in the background." }, turnId: "t1" }];
  // Past the grace period for a new turn: a session waiting on its own work isn't a stale "working".
  ctx.advance(61_000);
  await reconcile();
  assert.equal(ctx.store.agent(agentId)!.state, "working");
  paseo.backgroundWork = { count: 0 };
  await reconcile();
  await reconcile();
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, "Started the tests in the background.");
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(ctx.store.agent(agentId)!.state, "finished");
  assert.equal(task.ball.state, "needs_me");
  assert.equal(task.ball.reason, "Agent finished, your turn");
  assert.deepEqual(agentStateEvents(ctx.store, ctx.task.id), ["Agent finished", "Waiting on background work", "Agent started working"]);
});

test("the reconciler keeps a busy agent idle with background work working, unless it reported", async () => {
  for (const reported of [false, true]) {
    const ctx = setup();
    const agentId = await buildTurnStarted(ctx);
    if (reported) ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Implemented" });
    const { paseo, reconcile } = missedTurnEnd(ctx);
    paseo.backgroundWork = { count: 2 };
    await reconcile();
    assert.equal(ctx.store.agent(agentId)!.state, reported ? "finished" : "working", `reported ${reported}`);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, reported ? "review" : "build", `reported ${reported}`);
  }
});

test("a session left working after its routed turn isn't set finished past the grace period while its background work runs", async () => {
  const ctx = setup();
  const agentId = await planTurnStarted(ctx);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, "The plan");
  ctx.store.setAgentState(agentId, "working");
  const { paseo, reconcile } = missedTurnEnd(ctx);
  paseo.backgroundWork = { count: 1 };
  paseo.entries = [{ item: { type: "assistant_message", text: "The plan" }, turnId: "t1" }];
  ctx.advance(61_000);
  await reconcile();
  assert.equal(ctx.store.agent(agentId)!.state, "working");
});

test("a turn_ended racing the reconciler starts the next step once", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Implemented" });
  const { reconcile } = missedTurnEnd(ctx);
  await Promise.all([reconcile(), ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null)]);
  assert.equal(ctx.created.filter((c) => c.stepId === "review").length, 1);
});

test("the next turn of a session whose turn end was reconciled routes as usual", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  await missedTurnEnd(ctx).reconcile();
  assert.equal(ctx.store.getTask(ctx.task.id).gate, null);
  ctx.workflow.onTurnStarted(agentId, "t2");
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "The plan" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t2", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).gate, "approval");
});

test("a session handed new work isn't ended by the reconciler from its previous turn", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "plan", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.onTurnStarted(agentId, "t1");
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, "Plan.\n[[outcome: done]]");
  ctx.store.setGate(ctx.task.id, null);
  // continueSession's window: the session is working again, but Paseo still reports the old turn, idle.
  ctx.store.continueAgent(agentId, "plan", "Plan session continues");
  const { paseo, reconcile } = missedTurnEnd(ctx);
  paseo.entries = [{ item: { type: "assistant_message", text: "Plan.\n[[outcome: done]]" }, turnId: "t1" }];
  await reconcile();
  assert.equal(ctx.store.agent(agentId)!.state, "working");
  assert.equal(ctx.store.reconciledTurn(agentId), null);
  // So the new turn's own end, even without an id, still routes.
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, null, completed, "Plan v2.\n[[outcome: done]]");
  assert.equal(ctx.store.getTask(ctx.task.id).gate, "approval");
});

test("a turn that starts while the reconciler reads Paseo isn't ended by the stale read", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  const { paseo, reconcile } = missedTurnEnd(ctx);
  paseo.entries = [{ item: { type: "assistant_message", text: "Built.\n[[outcome: done]]" }, turnId: "t1" }];
  paseo.onRefetch = () => ctx.workflow.onTurnStarted(agentId, "t2");
  await reconcile();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.equal(ctx.store.agent(agentId)!.state, "working");
  assert.equal(ctx.store.reconciledTurn(agentId), null);
});

test("the task's hook list shows the hook agent running, then done once it reports, and skipped on a visit without automation", async () => {
  const ctx = await reachCheck();
  const qa = ctx.look.agentId;
  assert.deepEqual(ctx.store.taskHooks(ctx.task.id), [{ name: "Look", kind: "agent", state: "running", detail: null, agentId: qa, current: true, earlier: [] }]);

  ctx.workflow.reportOutcome(qa, { kind: "done", message: "Recorded the import flow" });
  await ctx.workflow.onTurnEnded(ctx.gateway, qa, "qa1", completed, null);
  assert.deepEqual(ctx.store.taskHooks(ctx.task.id), [{ name: "Look", kind: "agent", state: "done", detail: "Recorded the import flow", agentId: qa, current: false, earlier: [] }]);

  const manual = { stopRunning: true, runAutomation: false } as const;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", manual);
  assert.deepEqual(ctx.store.taskHooks(ctx.task.id), [], "Build has no hooks");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "check", manual);
  const [skipped] = ctx.store.taskHooks(ctx.task.id);
  assert.deepEqual([skipped?.state, skipped?.detail, skipped?.agentId], ["skipped", "Not started on this visit", null]);
  assert.deepEqual(skipped?.earlier.map((r) => [r.agentId, r.state, r.detail]), [[qa, "done", "Recorded the import flow"]], "the first visit's run is an earlier run");
});

test("an archived task refuses moves, sessions and steps, and changes nothing", async () => {
  const { workflow, gateway, task, store, created, stopped } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  store.archiveTask(task.id, "you");
  const archived = { message: `${task.key} is archived. Unarchive it first.` };
  await assert.rejects(workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: true }), archived);
  await assert.rejects(startSession(workflow, gateway, task.id), archived);
  await assert.rejects(workflow.completeHumanStep(gateway, task.id), archived);
  await assert.rejects(workflow.approve(gateway, task.id), archived);
  await assert.rejects(workflow.reject(gateway, task.id), archived);
  await assert.rejects(workflow.requestChanges(gateway, task.id, "More"), archived);
  await assert.rejects(workflow.answerQuestions(gateway, task.id, [], []), archived);
  await assert.rejects(workflow.respondPermission(gateway, task.id, "req_1", "allow"), archived);
  assert.equal(store.getTask(task.id).stepId, "define");
  assert.equal(created.length, 1);
  assert.deepEqual(stopped, []);
  store.unarchiveTask(task.id);
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  assert.equal(store.getTask(task.id).stepId, "plan");
});

test("a turn that ends on an archived task keeps its report but doesn't route", async () => {
  const { workflow, gateway, task, store, created } = setup();
  const { agentId } = await startSession(workflow, gateway, task.id);
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  store.archiveTask(task.id, "you");
  workflow.onTurnStarted(agentId, "t2");
  workflow.reportOutcome(agentId, { kind: "done", message: "Spec: merge playlists" });
  await workflow.onTurnEnded(gateway, agentId, "t2", completed, null);
  assert.equal(store.getTask(task.id).stepId, "define");
  assert.equal(store.latestOutcome(task.id)?.message, "Spec: merge playlists");
  assert.equal(store.events(task.id)[0]!.summary, "Not routed: the task is archived");
  assert.equal(created.length, 1);
});

// Paseo's turn ids restart per agent when its daemon restarts, so `foreground-turn-1` can run again in a session that already finished it.
const REUSED = "foreground-turn-1";

async function buildSessionPastTurn(ctx: ReturnType<typeof setup>, finished: string[] = [REUSED]) {
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  for (const turnId of finished) await ctx.workflow.onTurnEnded(ctx.gateway, agentId, turnId, completed, "Before the restart.");
  return agentId;
}

const reviewAgents = (ctx: ReturnType<typeof setup>) => ctx.created.filter((c) => c.stepId === "review").length;

test("a report in a turn reusing an ended turn's id routes on its end (BUG-270)", async () => {
  const ctx = setup("quick");
  const agentId = await buildSessionPastTurn(ctx);
  ctx.workflow.onTurnStarted(agentId, REUSED);
  assert.equal(ctx.store.agent(agentId)!.state, "working");
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Built" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, "After the restart.");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(ctx.store.agent(agentId)!.state, "finished");
  assert.equal(reviewAgents(ctx), 1);
});

test("a replayed end of a turn reusing an id still routes once", async () => {
  const ctx = setup("quick");
  const agentId = await buildSessionPastTurn(ctx);
  ctx.workflow.onTurnStarted(agentId, REUSED);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Built" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, null);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, null);
  assert.equal(reviewAgents(ctx), 1);
  assert.deepEqual(agentStateEvents(ctx.store, ctx.task.id).filter((s) => s === "Agent finished").length, 2, "one per run of the turn");
});

test("a later turn reusing its id collides on start and end, and still routes", async () => {
  const ctx = setup("quick");
  const agentId = await buildSessionPastTurn(ctx);
  ctx.workflow.onTurnStarted(agentId, "foreground-turn-2");
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "foreground-turn-2", completed, "Two.");
  // The restart: turn 1 runs again without a report, then turn 2.
  ctx.workflow.onTurnStarted(agentId, REUSED);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, "One again.");
  assert.equal(ctx.store.agent(agentId)!.state, "finished");
  ctx.workflow.onTurnStarted(agentId, "foreground-turn-2");
  assert.equal(ctx.store.agent(agentId)!.state, "working");
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Built" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "foreground-turn-2", completed, "Two again.");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
});

test("an earlier report doesn't route a later turn reusing a started id", async () => {
  const ctx = setup("quick");
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.onTurnStarted(agentId, REUSED);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, "Asking something.");
  ctx.store.setOutcome(agentId, { kind: "done", message: "An old report" });
  ctx.workflow.onTurnStarted(agentId, REUSED);
  assert.equal(ctx.store.agent(agentId)!.state, "working");
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, "No report this time.");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.equal(reviewAgents(ctx), 0);
});

test("a duplicate start before the turn's end changes nothing, so the turn's report still routes", async () => {
  const ctx = setup("quick");
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.onTurnStarted(agentId, REUSED);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Built" });
  ctx.workflow.onTurnStarted(agentId, REUSED);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
});

test("a duplicate start while the turn waits on a permission changes nothing", async () => {
  const ctx = setup("quick");
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.onTurnStarted(agentId, REUSED);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Built" });
  ctx.store.setAgentState(agentId, "permission", { summary: "Waiting for permission" });
  ctx.workflow.onTurnStarted(agentId, REUSED);
  assert.equal(ctx.store.agent(agentId)!.state, "permission");
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
});

test("a turn the restart killed runs again as a new turn, with no end recorded for it", async () => {
  const ctx = setup("quick");
  const agentId = await buildSessionPastTurn(ctx);
  ctx.workflow.onTurnStarted(agentId, "foreground-turn-2");
  // The restart kills turn 2 before its end is recorded; turn 1 runs again, reports and routes.
  ctx.workflow.onTurnStarted(agentId, REUSED);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Old report" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, "One again.");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: false });
  ctx.workflow.onTurnStarted(agentId, "foreground-turn-2");
  assert.equal(ctx.store.agent(agentId)!.state, "working");
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "foreground-turn-2", completed, "No report this time.");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  assert.equal(ctx.store.agent(agentId)!.state, "finished");
});

test("the reconciler routes a turn reusing an ended id when its turn_ended never came", async () => {
  const ctx = setup("quick");
  const agentId = await buildSessionPastTurn(ctx);
  ctx.workflow.onTurnStarted(agentId, REUSED);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Built" });
  ctx.advance(61_000);
  const { paseo, reconcile } = missedTurnEnd(ctx);
  paseo.entries = [{ item: { type: "assistant_message", text: "After the restart." }, turnId: REUSED }];
  await reconcile();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(reviewAgents(ctx), 1);
});

test("a turn the reconciler applied doesn't swallow a later run of its id", async () => {
  const ctx = setup("quick");
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.onTurnStarted(agentId, REUSED);
  const { paseo, reconcile } = missedTurnEnd(ctx);
  paseo.entries = [{ item: { type: "assistant_message", text: "Before the restart." }, turnId: REUSED }];
  await reconcile();
  assert.equal(ctx.store.reconciledTurn(agentId), REUSED);
  ctx.workflow.onTurnStarted(agentId, REUSED);
  assert.equal(ctx.store.reconciledTurn(agentId), null);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Built" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, REUSED, completed, "After the restart.");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
});

test("a report from a session outside the task's step doesn't move it and leaves one note, also on replay", async () => {
  const ctx = setup("quick");
  const { agentId: build } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.reportOutcome(build, { kind: "done", message: "Built" });
  await ctx.workflow.onTurnEnded(ctx.gateway, build, "b1", completed, null);
  const review = ctx.created.at(-1)!.agentId;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: false, runAutomation: false });
  ctx.workflow.reportOutcome(review, { kind: "done", message: "Send it to QA" });
  await ctx.workflow.onTurnEnded(ctx.gateway, review, "foreground-turn-7", completed, null);
  await ctx.workflow.onTurnEnded(ctx.gateway, review, "foreground-turn-7", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  const notes = ctx.store.events(ctx.task.id).filter((e) => e.summary.startsWith("Not routed"));
  assert.deepEqual(notes.map((e) => e.summary), ["Not routed: Review's session reported done, but the task is in Build"]);
});

test("a report from a session outside the task's step still leaves its note when the track is gone", async () => {
  let gone = false;
  const tracks: TrackSource<PromptedTrack> = { list: () => builtinPromptedTracks.list(), find: (id) => (gone ? undefined : builtinPromptedTracks.find(id)) };
  const ctx = setup("quick", tracks);
  const { agentId: build } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.reportOutcome(build, { kind: "done", message: "Built" });
  await ctx.workflow.onTurnEnded(ctx.gateway, build, "b1", completed, null);
  const review = ctx.created.at(-1)!.agentId;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: false, runAutomation: false });
  ctx.workflow.reportOutcome(review, { kind: "done", message: "Send it to QA" });
  gone = true;
  await ctx.workflow.onTurnEnded(ctx.gateway, review, "r1", completed, null);
  const notes = ctx.store.events(ctx.task.id).filter((e) => e.summary.startsWith("Not routed"));
  assert.deepEqual(notes.map((e) => e.summary), ["Not routed: review's session reported done, but the task is in build"]);
});

// --- polling the task's PR ---

const MINUTE = 60_000;
const pendingCheck = { name: "CI / Test", state: "pending" as const, url: "https://github.com/o/r/actions/1" };
const passedCheck = { ...pendingCheck, state: "passed" as const };
const foundOpen = (over: Partial<Extract<PrLookup, { kind: "found" }>> = {}): PrLookup => ({ ...(found("open") as Extract<PrLookup, { kind: "found" }>), ...over });

/** An open PR the board has just looked up, so its next poll waits for the cadence. */
async function polledTask(lookup: PrLookup = foundOpen()) {
  const ctx = setup();
  ctx.store.moveTask(ctx.task.id, "build");
  ctx.store.bindWorkspace(ctx.task.id, "wks_1", "/worktrees/task");
  ctx.github.result = lookup;
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  // Whether that first lookup found a change is the fast rate's business; these tests start from a settled task.
  ctx.advance(MINUTE + 1000);
  await ctx.workflow.pollPullRequests(ctx.gateway);
  return ctx;
}
type Ctx = Awaited<ReturnType<typeof polledTask>>;

/** Runs a sweep after `ms` and says whether it looked the task up. */
async function pollsAfter(ctx: Ctx, ms: number): Promise<boolean> {
  ctx.advance(ms);
  const before = ctx.github.lookups.length;
  await ctx.workflow.pollPullRequests(ctx.gateway);
  return ctx.github.lookups.length > before;
}

/** A second task with its own worktree and an open PR the board has never polled. */
function anotherTask(ctx: Ctx, dir: string, number = 77) {
  const other = ctx.store.createTask({ title: dir, description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  ctx.store.moveTask(other.id, "build");
  ctx.store.bindWorkspace(other.id, `wks_${dir}`, `/worktrees/${dir}`);
  ctx.store.recordPullRequest(other.id, { number, url: `https://github.com/o/r/pull/${number}`, state: "open" });
  return other;
}

test("polling looks up open and draft PRs, and not merged or closed ones", async () => {
  for (const [state, polled] of [["open", true], ["draft", true], ["merged", false], ["closed", false]] as const) {
    const ctx = await polledTask(found(state));
    assert.equal(await pollsAfter(ctx, 10 * MINUTE), polled, state);
  }
});

test("polling skips an archived task, a task in Done and a task whose worktree is gone", async () => {
  const stops: ((ctx: Ctx) => void)[] = [
    (ctx) => void ctx.store.archiveTask(ctx.task.id, "you"),
    (ctx) => void ctx.store.moveTask(ctx.task.id, DONE.id),
    (ctx) => ctx.store.forgetWorkspace(ctx.task.id),
  ];
  for (const stop of stops) {
    const ctx = await polledTask();
    stop(ctx);
    assert.equal(await pollsAfter(ctx, 10 * MINUTE), false);
  }
});

test("a settled PR is polled about every 5 minutes", async () => {
  const ctx = await polledTask();
  assert.equal(await pollsAfter(ctx, MINUTE + 1000), false);
  assert.equal(await pollsAfter(ctx, 3 * MINUTE), false);
  assert.equal(await pollsAfter(ctx, MINUTE), true);
});

test("a pending check is polled about every minute", async () => {
  const ctx = await polledTask(foundOpen({ checks: [pendingCheck] }));
  assert.equal(await pollsAfter(ctx, 30_000), false);
  assert.equal(await pollsAfter(ctx, 31_000), true);
  assert.equal(await pollsAfter(ctx, MINUTE + 1000), true);
});

test("right after a lookup found a change, the next poll comes at the fast rate, and then it settles", async () => {
  const ctx = await polledTask();
  assert.equal(await pollsAfter(ctx, 5 * MINUTE), true);
  ctx.github.result = foundOpen({ size: { files: 1, additions: 2, deletions: 3 } });
  assert.equal(await pollsAfter(ctx, 5 * MINUTE), true);
  assert.equal(await pollsAfter(ctx, MINUTE + 1000), true, "fast after the change");
  assert.equal(await pollsAfter(ctx, MINUTE + 1000), false, "settled again");
});

test("a check stuck pending for 30 minutes drops to the slow rate", async () => {
  const ctx = await polledTask(foundOpen({ checks: [pendingCheck] }));
  for (let i = 0; i < 31; i++) await pollsAfter(ctx, MINUTE + 1000);
  assert.equal(await pollsAfter(ctx, 5 * MINUTE), true);
  assert.equal(await pollsAfter(ctx, MINUTE + 1000), false);
  assert.equal(await pollsAfter(ctx, 4 * MINUTE), true);
});

test("a change while pending restarts the 30 minutes", async () => {
  const ctx = await polledTask(foundOpen({ checks: [pendingCheck] }));
  for (let i = 0; i < 31; i++) await pollsAfter(ctx, MINUTE + 1000);
  ctx.github.result = foundOpen({ checks: [pendingCheck, { ...passedCheck, name: "CI / Lint" }] });
  assert.equal(await pollsAfter(ctx, 5 * MINUTE), true);
  assert.equal(await pollsAfter(ctx, MINUTE + 1000), true);
  assert.equal(await pollsAfter(ctx, MINUTE + 1000), true);
});

test("a refresh counts towards the timing", async () => {
  const ctx = await polledTask();
  ctx.advance(4 * MINUTE + 30_000);
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.equal(await pollsAfter(ctx, MINUTE), false, "a poll waits a whole period after the refresh");
});

test("a task polling hasn't seen is due now, as after a reload", async () => {
  const ctx = setup();
  ctx.store.moveTask(ctx.task.id, "build");
  ctx.store.bindWorkspace(ctx.task.id, "wks_1", "/worktrees/task");
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "open" });
  ctx.github.result = found("open");
  await ctx.workflow.pollPullRequests(ctx.gateway);
  assert.deepEqual(ctx.github.lookups, ["/worktrees/task"]);
  assert.deepEqual(ctx.store.getTask(ctx.task.id).prSize, { files: 17, additions: 446, deletions: 69 });
});

test("a merge found by polling updates the chip and adds its event, moves nothing, and ends polling", async () => {
  const ctx = await polledTask();
  const step = ctx.store.getTask(ctx.task.id).stepId;
  const events = ctx.store.events(ctx.task.id).length;
  ctx.github.result = found("merged");
  assert.equal(await pollsAfter(ctx, 5 * MINUTE), true);
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.pr?.state, "merged");
  assert.equal(task.stepId, step);
  assert.equal(ctx.store.events(ctx.task.id).length, events + 1);
  assert.equal(await pollsAfter(ctx, 10 * MINUTE), false);
});

test("gh missing or signed out sets the one notice, ends the sweep and holds polling for 5 minutes", async () => {
  const ctx = await polledTask();
  anotherTask(ctx, "second");
  ctx.github.result = { kind: "unavailable", reason: "gh isn't signed in." };
  ctx.advance(5 * MINUTE);
  const before = ctx.github.lookups.length;
  await ctx.workflow.pollPullRequests(ctx.gateway);
  assert.equal(ctx.github.lookups.length, before + 1, "the sweep ends at the first unavailable lookup");
  assert.equal(ctx.store.prNotice(), "gh isn't signed in.");
  assert.equal(await pollsAfter(ctx, 4 * MINUTE), false, "held");
  assert.equal(await pollsAfter(ctx, MINUTE + 1000), true, "tries again");

  // A lookup that reaches GitHub lifts the hold and the notice, however it came about.
  ctx.github.result = foundOpen();
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.prNotice(), null);
  assert.equal(await pollsAfter(ctx, 1000), true, "the other task is due straight away");
});

test("a lookup that fails for one task doesn't lift the hold", async () => {
  const ctx = await polledTask();
  ctx.github.result = { kind: "unavailable", reason: "gh isn't signed in." };
  assert.equal(await pollsAfter(ctx, 5 * MINUTE), true);
  ctx.github.result = { kind: "failed", error: "no branch" };
  await ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  assert.equal(await pollsAfter(ctx, 4 * MINUTE), false, "still held");
});

test("a repeated unavailable answer writes nothing more", async () => {
  const ctx = await polledTask();
  ctx.github.result = { kind: "unavailable", reason: "gh isn't signed in." };
  await pollsAfter(ctx, 5 * MINUTE);
  const writes = ctx.writes.count;
  assert.equal(await pollsAfter(ctx, 5 * MINUTE + 1000), true);
  assert.equal(ctx.writes.count, writes);
});

test("any other failure keeps the last known values, shows no error and doesn't stop the sweep", async () => {
  const ctx = await polledTask(foundOpen({ checks: [passedCheck] }));
  anotherTask(ctx, "second");
  ctx.github.result = { kind: "failed", error: "HTTP 502" };
  ctx.advance(5 * MINUTE + 1000);
  await ctx.workflow.pollPullRequests(ctx.gateway);
  assert.deepEqual(ctx.github.lookups.slice(-2), ["/worktrees/task", "/worktrees/second"]);
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual(task.prChecks, [passedCheck]);
  assert.deepEqual(task.prSize, { files: 17, additions: 446, deletions: 69 });
  assert.equal(ctx.store.prNotice(), null);
});

test("a poll skips a task whose lookup is running, without queueing another", async () => {
  const ctx = await polledTask();
  ctx.advance(5 * MINUTE);
  let answer!: (lookup: PrLookup) => void;
  ctx.github.result = () => new Promise<PrLookup>((resolve) => (answer = resolve));
  const running = ctx.workflow.refreshPullRequest(ctx.gateway, ctx.task.id);
  await Promise.resolve();
  const before = ctx.github.lookups.length;
  const sweep = ctx.workflow.pollPullRequests(ctx.gateway);
  await new Promise((resolve) => setImmediate(resolve));
  ctx.github.result = foundOpen();
  answer(foundOpen());
  await Promise.all([running, sweep]);
  assert.equal(ctx.github.lookups.length, before);
});

test("a sweep's lookups run one at a time", async () => {
  const ctx = await polledTask();
  anotherTask(ctx, "second");
  ctx.advance(5 * MINUTE);
  let running = 0;
  let most = 0;
  ctx.github.result = async () => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setImmediate(resolve));
    running--;
    return foundOpen();
  };
  await ctx.workflow.pollPullRequests(ctx.gateway);
  assert.equal(most, 1);
  assert.ok(ctx.github.lookups.includes("/worktrees/second"));
});

test("an unchanged poll writes nothing", async () => {
  const ctx = await polledTask(foundOpen({ checks: [passedCheck] }));
  const writes = ctx.writes.count;
  const before = ctx.store.getTask(ctx.task.id);
  assert.equal(await pollsAfter(ctx, 5 * MINUTE + 1000), true);
  assert.equal(ctx.writes.count, writes);
  assert.deepEqual(ctx.store.getTask(ctx.task.id), before);
});

test("a new push updates size and checks with the PR's state and URL unchanged, adding no event", async () => {
  const ctx = await polledTask(foundOpen({ checks: [passedCheck] }));
  const before = ctx.store.getTask(ctx.task.id);
  const events = ctx.store.events(ctx.task.id).length;
  ctx.github.result = foundOpen({ checks: [pendingCheck], size: { files: 18, additions: 500, deletions: 70 } });
  assert.equal(await pollsAfter(ctx, 5 * MINUTE + 1000), true);
  const after = ctx.store.getTask(ctx.task.id);
  assert.deepEqual(after.prChecks, [pendingCheck]);
  assert.equal(after.prSize?.files, 18);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(ctx.store.events(ctx.task.id).length, events);
});

test("a poll that finds the PR conflicting records its base quietly, with no event and the same last activity", async () => {
  const ctx = await polledTask();
  const before = ctx.store.getTask(ctx.task.id);
  const events = ctx.store.events(ctx.task.id).length;
  ctx.github.result = foundOpen({ conflicts: true, base: "main" });
  assert.equal(await pollsAfter(ctx, 5 * MINUTE + 1000), true);
  const after = ctx.store.getTask(ctx.task.id);
  assert.equal(after.prConflictsWith, "main");
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(ctx.store.events(ctx.task.id).length, events);
  assert.deepEqual(after.ball, before.ball);
  // A change counts as one for the poll clock: the next poll comes after about a minute.
  assert.equal(await pollsAfter(ctx, MINUTE + 1000), true);
});

test("GitHub not knowing yet keeps the last known PR conflicts, and merging cleanly clears them", async () => {
  const ctx = await polledTask(foundOpen({ conflicts: true }));
  assert.equal(ctx.store.getTask(ctx.task.id).prConflictsWith, "main");
  ctx.github.result = foundOpen({ conflicts: null });
  await pollsAfter(ctx, 5 * MINUTE + 1000);
  assert.equal(ctx.store.getTask(ctx.task.id).prConflictsWith, "main");
  ctx.github.result = foundOpen({ conflicts: false });
  await pollsAfter(ctx, 5 * MINUTE + 1000);
  assert.equal(ctx.store.getTask(ctx.task.id).prConflictsWith, null);
  ctx.github.result = foundOpen({ conflicts: null });
  await pollsAfter(ctx, 5 * MINUTE + 1000);
  assert.equal(ctx.store.getTask(ctx.task.id).prConflictsWith, null);
});

test("an unchanged conflicting poll writes nothing", async () => {
  const ctx = await polledTask(foundOpen({ conflicts: true }));
  const writes = ctx.writes.count;
  assert.equal(await pollsAfter(ctx, 5 * MINUTE + 1000), true);
  assert.equal(ctx.writes.count, writes);
});

test("a new PR on the branch doesn't inherit the old PR's conflicts while GitHub doesn't know", async () => {
  const ctx = await polledTask(foundOpen({ conflicts: true }));
  ctx.github.result = { ...(found("open", 43) as Extract<PrLookup, { kind: "found" }>), conflicts: null };
  await pollsAfter(ctx, 5 * MINUTE + 1000);
  assert.equal(ctx.store.getTask(ctx.task.id).prConflictsWith, null);
});

test("a poll that started before Merge PR recorded the merge changes nothing", async () => {
  const ctx = await polledTask(foundOpen({ checks: [passedCheck] }));
  ctx.advance(5 * MINUTE + 1000);
  let answer!: (lookup: PrLookup) => void;
  ctx.github.result = () => new Promise<PrLookup>((resolve) => (answer = resolve));
  const sweep = ctx.workflow.pollPullRequests(ctx.gateway);
  await new Promise((resolve) => setImmediate(resolve));
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "merged" }, "Merged PR #42 (merge)");
  answer(foundOpen({ checks: [pendingCheck], size: { files: 1, additions: 1, deletions: 1 }, conflicts: true }));
  await sweep;
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.prConflictsWith, null);
  assert.equal(task.pr?.state, "merged");
  assert.deepEqual(task.prChecks, [passedCheck]);
  assert.equal(task.prSize?.files, 17);
});

test("a task deleted mid-sweep doesn't end the sweep", async () => {
  const ctx = await polledTask();
  const doomed = anotherTask(ctx, "doomed");
  anotherTask(ctx, "last");
  ctx.advance(5 * MINUTE + 1000);
  ctx.github.result = async () => {
    if (ctx.store.listCards().some((c) => c.id === doomed.id)) ctx.store.deleteTask(doomed.id);
    return foundOpen();
  };
  await ctx.workflow.pollPullRequests(ctx.gateway);
  assert.ok(ctx.github.lookups.includes("/worktrees/last"));
});

// --- Project commands and {round}/{feedback} in step prompts ---

const roundTracks = trackSource<PromptedTrack>([
  parseTrack({
    id: "rounds",
    name: "Rounds",
    steps: [
      { id: "build", name: "Build", exit: "auto", prompt: "Build it" },
      { id: "check", name: "Check", exit: "auto", prompt: "Check round {round}: {feedback}" },
      { id: "test", name: "Test", exit: "human", changes: "build" },
    ],
  }),
]);

test("{round} in a step prompt is its runs plus one, and {feedback} the newest Request changes feedback since it last ran", async () => {
  const ctx = setup("rounds", roundTracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  const build = ctx.created.at(-1)!.agentId;
  await finish(ctx, "done", "Built", "b1");
  assert.match(ctx.created.at(-1)!.prompt, /^Check round 1: \(none: this is the first round/);
  await finish(ctx, "done", "Checked", "c1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page", { skipReview: false });
  ctx.workflow.onTurnStarted(build, "b2-start");
  ctx.workflow.reportOutcome(build, { kind: "done", message: "Fixed" });
  await ctx.workflow.onTurnEnded(ctx.gateway, build, "b2", completed, null);
  assert.equal(ctx.created.at(-1)!.stepId, "check");
  assert.match(ctx.created.at(-1)!.prompt, /^Check round 2: Pager skips the last page/);
});

test("{feedback} in a fresh agent's step prompt is the Request changes feedback that starts it", async () => {
  const tracks = trackSource<PromptedTrack>([
    parseTrack({
      id: "fixes",
      name: "Fixes",
      steps: [
        { id: "build", name: "Build", exit: "auto", prompt: "Build it" },
        { id: "test", name: "Test", exit: "human", changes: "fix" },
        { id: "fix", name: "Fix", exit: "auto", prompt: "Fix: {feedback}" },
      ],
    }),
  ]);
  const ctx = setup("fixes", tracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  await finish(ctx, "done", "Built", "b1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page", { skipReview: false });
  assert.equal(ctx.created.at(-1)!.stepId, "fix");
  assert.match(ctx.created.at(-1)!.prompt, /^Fix: Pager skips the last page/);
});

test("an agent step whose prompt needs a command the project lacks doesn't start, and says which", async () => {
  const tracks = trackSource<PromptedTrack>([parseTrack({ id: "lints", name: "Lints", steps: [{ id: "lint", name: "Lint", exit: "auto", prompt: "Run {commands.lint}" }] })]);
  const ctx = setup("lints", tracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "lint", { stopRunning: true, runAutomation: true });
  assert.equal(ctx.created.length, 0);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "lint");
  assert.equal(ctx.store.events(ctx.task.id)[0]!.summary, "Couldn't start the Lint agent: this project defines no lint command; add one to .paseo/multitrack.yaml");
});

test("a step prompt's commands render with the session's port, looked up only when named", async () => {
  const looked: string[] = [];
  const tracks = trackSource<PromptedTrack>([parseTrack({ id: "lints", name: "Lints", steps: [{ id: "lint", name: "Lint", exit: "auto", prompt: "Run {commands.lint}" }] })]);
  const store = new Store(new DatabaseSync(":memory:"), tracks);
  const workflow = new Workflow(store, tracks, undefined, { project: async (_w, projectPath) => (looked.push(projectPath), { state: "ok", commands: { lint: { command: "npm run lint -- --port 4100" } }, prompts: {} }) });
  const { gateway, created } = fakeGateway();
  const task = store.createTask({ title: "Lint", description: "", trackId: "lints", projectPath: "/repo", projectName: "repo" });
  await workflow.move(gateway, task.id, "lint", { stopRunning: true, runAutomation: true });
  assert.match(created[0]!.prompt, /^Run npm run lint -- --port 4100/);
  assert.deepEqual(looked, ["/repo"]);
});

test("a template step's prompt is its shipped library prompt, the prompts it names expanded", async () => {
  const ctx = setup();
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  const prompt = ctx.created[0]!.prompt;
  assert.match(prompt, /^Implement this task following the approved plan, then open a draft pull request\.\n\n# FEAT-1 Playlist import\n\nImport playlists/);
  assert.ok(prompt.includes("3. Run the project's checks:\n- Tests: (none set)\n- Lint: (none set)\nIf none is set"));
  assert.doesNotMatch(prompt, /\{prompts\./);
});

test("your library's prompt wins over the shipped one, and the project file's over both; removing yours falls back", async () => {
  const yours = mkdtempSync(join(tmpdir(), "your-library-"));
  writeFileSync(join(yours, "plan.md"), "My plan prompt for {task.key}.\n");
  const library = new PromptLibrary(SHIPPED_LIBRARY_FILES, yours);
  const planPrompt = async (prompts: Record<string, string> = {}) => {
    const ctx = setup("feature", builtinPromptedTracks, { library, prompts });
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "plan", { stopRunning: true, runAutomation: true });
    return ctx.created[0]!.prompt;
  };
  assert.match(await planPrompt(), /^My plan prompt for FEAT-1\./);
  assert.match(await planPrompt({ plan: "The project's plan prompt." }), /^The project's plan prompt\./);
  rmSync(join(yours, "plan.md"));
  assert.match(await planPrompt(), /^Write an implementation plan for this task\./);
});

test("a step whose library reference resolves nowhere doesn't start, and names the prompt", async () => {
  const tracks = trackSource<PromptedTrack>([parseTrack({ id: "docs", name: "Docs", steps: [{ id: "draft", name: "Draft", exit: "auto", prompt: "Lead-in.\n\n{prompts.house-style}" }] })]);
  const ctx = setup("docs", tracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "draft", { stopRunning: true, runAutomation: true });
  assert.equal(ctx.created.length, 0);
  assert.equal(ctx.store.events(ctx.task.id)[0]!.summary, "Couldn't start the Draft agent: this project defines no house-style prompt, and the prompt library has none; add one to .paseo/multitrack.yaml or the prompt library, or check the name");
});

test("a step whose prompts loop doesn't start, and says where", async () => {
  const tracks = trackSource<PromptedTrack>([parseTrack({ id: "docs", name: "Docs", steps: [{ id: "draft", name: "Draft", exit: "auto", prompt: "{prompts.a}" }] })]);
  const ctx = setup("docs", tracks, { prompts: { a: "{prompts.b}", b: "{prompts.a}" } });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "draft", { stopRunning: true, runAutomation: true });
  assert.equal(ctx.created.length, 0);
  assert.equal(ctx.store.events(ctx.task.id)[0]!.summary, "Couldn't start the Draft agent: {prompts.a} loops: a → b → a");
});

test("an optional step whose prompts loop isn't skipped: it fails to start, and says where", async () => {
  const tracks = trackSource<PromptedTrack>([parseTrack({ id: "docs", name: "Docs", steps: [{ id: "draft", name: "Draft", exit: "auto", optional: true, prompt: "{prompts.a}" }] })]);
  const ctx = setup("docs", tracks, { prompts: { a: "{prompts.b}", b: "{prompts.a}" } });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "draft", { stopRunning: true, runAutomation: true });
  assert.equal(ctx.created.length, 0);
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  assert.ok(summaries.includes("Couldn't start the Draft agent: {prompts.a} loops: a → b → a"), summaries.join("\n"));
  assert.ok(!summaries.some((s) => /skipped/.test(s)), summaries.join("\n"));
});

test("a library prompt that places the attachments gets them listed once", async () => {
  const tracks = trackSource<PromptedTrack>([parseTrack({ id: "docs", name: "Docs", steps: [{ id: "draft", name: "Draft", exit: "auto", prompt: "{prompts.files}" }] })]);
  const { store, gateway, task, created } = setup("docs", tracks);
  const files = [{ name: "shot.png", path: "/data/attachments/t/shot.png" }];
  const project = async () => ({ state: "ok" as const, commands: {}, prompts: { files: "Look at:\n{task.attachments}" } });
  const workflow = new Workflow(store, tracks, () => files, { project });
  await workflow.move(gateway, task.id, "draft", { stopRunning: true, runAutomation: true });
  assert.equal(created[0]!.prompt.split("/data/attachments/t/shot.png").length, 2, created[0]!.prompt);
});

test("an optional hook whose library reference resolves nowhere is skipped", async () => {
  const tracks = trackSource<PromptedTrack>([
    parseTrack({ id: "docs", name: "Docs", steps: [{ id: "check", name: "Check", exit: "human", before: [{ agent: "Style", prompt: "{prompts.house-style}", optional: true }] }] }),
  ]);
  const ctx = setup("docs", tracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "check", { stopRunning: true, runAutomation: true });
  assert.equal(ctx.created.length, 0);
  assert.ok(ctx.store.events(ctx.task.id).some((e) => /Style skipped: .*defines no house-style prompt/.test(e.summary)), ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"));
});

// --- Feature's Run tests: Build → Run tests → Review ---

/** A Feature task whose Build agent reported done, with `commands`. */
async function featureBuilt(commands: Commands = {}) {
  const ctx = setup("feature", builtinPromptedTracks, { commands });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  await finish(ctx, "done", "Implemented the import", "b1");
  return ctx;
}

const NPM_TEST = { test: { command: "npm test" } };

test("Feature's Run tests runs the project's test command in the worktree after Build, and a pass enters Review, which reads Build's report", async () => {
  const ctx = await featureBuilt(NPM_TEST);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "run-tests");
  assert.deepEqual([ctx.runner.starts[0]!.command, ctx.runner.starts[0]!.cwd], ["npm test", "/worktrees/task"]);
  ctx.runner.finish(ctx.runner.last(), 0, "all 12 passed\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.match(ctx.created.at(-1)!.prompt, /Implemented the import/);
});

test("a failing Run tests sends a Feature task back to Build's session with the verdict and the output's tail", async () => {
  const ctx = await featureBuilt(NPM_TEST);
  const build = ctx.created.find((c) => c.stepId === "build")!.agentId;
  ctx.runner.finish(ctx.runner.last(), 1, "not ok 2 imports\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "build");
  const rework = ctx.sent.at(-1)!;
  assert.equal(rework.agentId, build);
  assert.match(rework.text, /`npm test` failed \(exit 1\)\n\n```\nnot ok 2 imports\n```/);
});

test("without a test command, Feature's Run tests is skipped with a note and Review starts", async () => {
  const ctx = await featureBuilt();
  assert.equal(ctx.runner.starts.length, 0);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.ok(ctx.store.events(ctx.task.id).some((e) => /^Run tests skipped: .*defines no test command/.test(e.summary)));
});

test("Skip Review from Feature's Tests & QA goes Build → Run tests → QA → Tests & QA", async () => {
  const ctx = await featureBuilt({ ...QA_COMMANDS, ...NPM_TEST });
  const passTests = async () => {
    ctx.runner.finish(ctx.runner.last(), 0, "all passed\n");
    await ctx.workflow.reconcileDeploys(ctx.gateway);
  };
  await passTests();
  await finish(ctx, "done", "Converged", "r1");
  await finish(ctx, "done", "Video and steps", "q1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  assert.equal(humanStep(builtinTracks.find("feature")!, ctx.store.getTask(ctx.task.id))?.requestChanges?.skipLabel, "Skip Review");
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pager skips the last page");
  await finish(ctx, "done", "Fixed the pager", "c1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "run-tests");
  await passTests();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "qa");
  await finish(ctx, "done", "Video 2", "q2");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  assert.equal(ctx.created.filter((c) => c.stepId === "review").length, 1, "Review didn't run again");
});

// --- Feature's Merges cleanly: the check before Tests & QA ---

/** A Feature task whose Review just reported done, so it entered Tests & QA and Merges cleanly started (no QA command). */
async function enteringTest() {
  const ctx = await reachReview({ trackId: "feature" });
  const review = ctx.created.at(-1)!.agentId;
  ctx.workflow.reportOutcome(review, { kind: "done", message: "Converged" });
  await ctx.workflow.onTurnEnded(ctx.gateway, review, "r1", completed, null);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
  return ctx;
}

test("entering Feature's Tests & QA runs Merges cleanly first, in the worktree; once it passes Tests & QA is yours", async () => {
  const ctx = await enteringTest();
  const run = ctx.runner.starts.at(-1)!;
  assert.deepEqual([run.command, run.cwd], [MERGES_CLEANLY_HOOK.command, "/worktrees/task"]);
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Merges cleanly running (1/1)");
  ctx.runner.finish(run.id, 0, "Merges cleanly into origin/release/2.\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Ready for you: Tests & QA");
});

test("a failing Merges cleanly keeps the task in Tests & QA under Needs you, and Request changes starts from the conflicted files", async () => {
  const ctx = await enteringTest();
  const conflict = "Conflicts with origin/release/2 in:\nsrc/pager.ts\nRebase onto origin/release/2.\n";
  ctx.runner.finish(ctx.runner.last(), 1, conflict);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.stepId, task.ball.state], ["test", "needs_me"]);
  const prefill = hookFailurePrefill(task.wrapup ?? null, null)!;
  assert.match(prefill, /^Merges cleanly failed \(/);
  assert.match(prefill, /src\/pager\.ts\nRebase onto origin\/release\/2\./);
});

// --- Merge steps (FEAT-430): the tracker merges the task's PR on its own, on a track that merges on its own ---

/** Judge risk → Merge (a merge step) → Review (a human step) → Done, on a track that merges on its own. */
const depsTracks = trackSource<PromptedTrack>([
  ...BUILTIN_PROMPTED_TRACKS,
  parseTrack({
    id: "deps",
    name: "Deps",
    merges: true,
    steps: [
      { id: "judge", name: "Judge risk", exit: "auto", prompt: "Judge {task.title}", routes: { question: "review", issues: "review" } },
      { id: "merge", name: "Merge", merge: true, routes: { done: "done", issues: "review" } },
      { id: "review", name: "Review", changes: "judge" },
    ],
  }),
]);

const MERGE_SHA = "0123456789abcdef0123456789abcdef01234567";
const check = (name: string, status: string, conclusion: string | null) => ({ __typename: "CheckRun", name, workflowName: "CI", status, conclusion, detailsUrl: `https://ci/${name}`, startedAt: "2026-11-01T00:00:00Z" });
const GREEN = [check("test", "COMPLETED", "SUCCESS"), check("docs", "COMPLETED", "SKIPPED")];

/**
 * A Deps task whose PR #42 is open, with green checks and the worktree at the PR's head, after Judge risk reported
 * done: the task entered Merge. `prep` changes GitHub or the worktree before Judge reports.
 */
async function judgedLowRisk(prep: (ctx: ReturnType<typeof setup>) => void = () => {}) {
  const ctx = setup("deps", depsTracks);
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "open" });
  ctx.worktree.head = MERGE_SHA;
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN };
  prep(ctx);
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: `Low risk at ${MERGE_SHA}` });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", { kind: "completed" }, null);
  return ctx;
}

const mergeCalls = (ctx: ReturnType<typeof setup>) => ctx.ghCli.calls.filter((c) => c.args[1] === "merge");

test("a merge step merges a green, mergeable, open PR at the judged commit on its own, deletes its branch and moves on to its done target", async () => {
  const ctx = await judgedLowRisk();
  assert.deepEqual(mergeCalls(ctx).map((c) => c.args), [["pr", "merge", "42", "--merge", "--match-head-commit", MERGE_SHA]]);
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.stepId, "done");
  assert.equal(task.pr?.state, "merged");
  const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
  assert.ok(summaries.includes("Merged PR #42 on its own (merge)"), summaries.join("\n"));
  assert.ok(!summaries.includes("PR #42 merged"), "one merged event, not two");
  assert.deepEqual(ctx.deletions[0], { projectPath: "/worktrees/task", branch: "task/playlist-import", side: "remote", expectedHead: MERGE_SHA });
});

test("a merge step follows the repository's merge method, and keeps the branch with the setting off", async () => {
  const ctx = setup("deps", depsTracks, { deletesBranchAfterMerge: async () => false });
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "open" });
  ctx.worktree.head = MERGE_SHA;
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN };
  ctx.ghCli.gh.repo = { mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: true };
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Low risk" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", { kind: "completed" }, null);
  assert.deepEqual(mergeCalls(ctx).map((c) => c.args[3]), ["--squash"]);
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Merged PR #42 on its own (squash)"));
  assert.deepEqual(ctx.deletions.filter((d) => d.side === "remote"), []);
});

test("a merge step that won't merge notes why and routes issues, running no gh pr merge", async () => {
  const cases: [string, (ctx: ReturnType<typeof setup>) => void, string][] = [
    ["moved head", (ctx) => void (ctx.worktree.head = "fedcba9876543210fedcba9876543210fedcba98"), "PR #42's head moved since it was judged (judged fedcba9, now 0123456)"],
    ["failed check", (ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: [...GREEN, check("lint", "COMPLETED", "FAILURE")] }), "Checks failed: CI / lint"],
    ["failed run re-run green", (ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: [{ ...check("test", "COMPLETED", "FAILURE"), startedAt: "2026-10-31T00:00:00Z" }, ...GREEN] }), "A run of CI / test failed on this commit (even if a later run passed): merge it from Review"],
    ["pending check", (ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: [...GREEN, check("lint", "IN_PROGRESS", null)] }), "Checks still running: CI / lint"],
    ["no checks", (ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: [] }), "PR #42 has no checks, so nothing shows it works"],
    ["draft", (ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, isDraft: true }), "PR #42 is a draft"],
    ["conflicting", (ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, mergeable: "CONFLICTING" }), "PR #42 conflicts with main"],
    ["unknown mergeability", (ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, mergeable: "UNKNOWN" }), "GitHub hasn't worked out yet whether PR #42 merges cleanly"],
    ["closed", (ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, state: "CLOSED" }), "PR #42 isn't open any more: it was closed"],
    ["no method", (ctx) => void (ctx.ghCli.gh.repo = { mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: false }), "The repository allows no merge method"],
  ];
  for (const [label, prep, reason] of cases) {
    const ctx = await judgedLowRisk(prep);
    assert.deepEqual(mergeCalls(ctx), [], `${label}: gh pr merge never ran`);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review", label);
    const summaries = ctx.store.events(ctx.task.id).map((e) => e.summary);
    assert.ok(summaries.includes(`Not merged on its own: ${reason}`), `${label}: ${summaries.join("\n")}`);
  }
});

test("a merge step waits while GitHub is still working out whether the PR merges cleanly, as it is right after another PR merged", async () => {
  const ctx = await judgedLowRisk((ctx) => {
    ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, mergeable: "UNKNOWN" };
    ctx.pauses.then = () => void (ctx.pauses.count === 2 && (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, mergeable: "MERGEABLE" }));
  });
  assert.equal(mergeCalls(ctx).length, 1);
  assert.equal(ctx.store.getTask(ctx.task.id).pr?.state, "merged");
  // One that stays unknown is given up on, after a bounded wait.
  const stuck = await judgedLowRisk((ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, mergeable: "UNKNOWN" }));
  assert.equal(stuck.pauses.count, 6);
  assert.equal(stuck.store.getTask(stuck.task.id).stepId, "review");
});

test("a merge GitHub refuses notes gh's words and routes issues", async () => {
  const ctx = await judgedLowRisk((ctx) => void (ctx.ghCli.gh.mergeError = execError({ stderr: "Head branch was modified. Review and try the merge again.\nmore" })));
  assert.equal(mergeCalls(ctx).length, 1);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(ctx.store.getTask(ctx.task.id).pr?.state, "open");
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Not merged on its own: Head branch was modified. Review and try the merge again."));
});

test("a task moved out of a merge step while gh looks the PR up doesn't merge", async () => {
  let release!: () => void;
  let ctx!: ReturnType<typeof setup>;
  const judged = judgedLowRisk((c) => {
    ctx = c;
    c.ghCli.gh.repoGate = new Promise((resolve) => (release = resolve));
  });
  while (!ctx.ghCli.calls.some((c) => c.args[0] === "repo")) await new Promise((resolve) => setImmediate(resolve));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: false });
  release();
  await judged;
  assert.deepEqual(mergeCalls(ctx), []);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.equal(ctx.store.getTask(ctx.task.id).pr?.state, "open");
});

test("a task moved during the merge to another track's step of the same id stays where it was put", async () => {
  const tracks = trackSource<PromptedTrack>([
    ...depsTracks.list(),
    parseTrack({ id: "other", name: "Other", steps: [{ id: "merge", name: "Hold" }] }),
  ]);
  let release!: () => void;
  const ctx = setup("deps", tracks);
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "open" });
  ctx.worktree.head = MERGE_SHA;
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN };
  ctx.ghCli.gh.repoGate = new Promise((resolve) => (release = resolve));
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: `Low risk at ${MERGE_SHA}` });
  const judged = ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", { kind: "completed" }, null);
  while (!ctx.ghCli.calls.some((c) => c.args[0] === "repo")) await new Promise((resolve) => setImmediate(resolve));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "merge", { stopRunning: true, runAutomation: false, trackId: "other" });
  release();
  await judged;
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.trackId, "other");
  assert.equal(task.stepId, "merge");
  assert.ok(!ctx.store.events(ctx.task.id).some((e) => e.summary.startsWith("Not merged on its own")));
});

test("on the Dependabot track, Request changes from Review goes back through Judge risk before anything merges", async () => {
  const ctx = setup("dependabot", trackSource<PromptedTrack>([...BUILTIN_PROMPTED_TRACKS, DEPENDABOT_TEMPLATE]));
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "open" });
  ctx.worktree.head = MERGE_SHA;
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN };
  const ciPasses = async () => {
    ctx.runner.finish(ctx.runner.last(), 0, "green\n");
    await ctx.workflow.reconcileDeploys(ctx.gateway);
  };
  const report = async (stepId: string, kind: "done" | "question", turn: string) => {
    const agentId = ctx.created.filter((c) => c.stepId === stepId).at(-1)!.agentId;
    ctx.workflow.reportOutcome(agentId, { kind, message: `${stepId} ${kind}` });
    await ctx.workflow.onTurnEnded(ctx.gateway, agentId, turn, completed, null);
  };
  await ctx.workflow.startFirstStep(ctx.gateway, ctx.task.id);
  await ciPasses();
  await report("judge", "question", "t1");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Pin the minor instead");
  await report("fix", "done", "t2");
  await ciPasses();
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "judge");
  assert.deepEqual(mergeCalls(ctx), []);
  await report("judge", "done", "t3");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
  assert.equal(mergeCalls(ctx).length, 1);
});

// --- A hand move (QUICK-488): on a track that merges on its own, the next arrival at a merge step waits for Run Merge ---

/** Deps QA with an optional QA, which a project without a qa command skips. */
const optQaTracks = trackSource<PromptedTrack>([
  ...BUILTIN_PROMPTED_TRACKS,
  parseTrack({
    id: "deps-opt",
    name: "Deps optional QA",
    merges: true,
    steps: [
      { id: "wait-ci", name: "Wait for CI", script: "gh pr checks", routes: { done: "judge", issues: "fix" } },
      { id: "fix", name: "Fix", exit: "auto", prompt: "Fix" },
      { id: "judge", name: "Judge risk", exit: "auto", prompt: "Judge", routes: { question: "review", issues: "fix" } },
      { id: "qa", name: "QA", exit: "auto", optional: true, prompt: "QA with {commands.qa}", routes: { issues: "fix" } },
      { id: "merge", name: "Merge", merge: true, routes: { done: "done", issues: "review" } },
      { id: "review", name: "Review", changes: "fix" },
    ],
  }),
]);

/** The task waits in Merge, merged by nothing, with Run Merge offered. */
async function waitsForRunMerge(ctx: ReturnType<typeof setup>) {
  assert.deepEqual(mergeCalls(ctx), []);
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.stepId, "merge", ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"));
  assert.equal(task.ball.reason, "Merge didn't run");
  assert.equal((await ctx.workflow.prepareMerge(ctx.gateway, ctx.task.id)).mergeStep, true);
}

test("a task moved by hand into an optional step that's skipped doesn't merge on its own: it waits for Run Merge", async () => {
  const ctx = setup("deps-opt", optQaTracks, { deploys: false });
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN, headRefOid: SHA_A };
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "fix", { stopRunning: true, runAutomation: true });
  ctx.worktree.head = SHA_A;
  const agentId = ctx.created.findLast((c) => c.stepId === "fix")!.agentId;
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "fixed" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "qa", { stopRunning: true, runAutomation: true });
  await waitsForRunMerge(ctx);
});

test("a task moved by hand into the step before Merge doesn't merge on its own when that step reports done", async () => {
  const ctx = await depsQa();
  await ctx.report("judge", SHA_A, "question");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "qa", { stopRunning: true, runAutomation: true });
  await ctx.report("qa", SHA_A);
  await waitsForRunMerge(ctx);
  // Run Merge, which you confirm, merges it and goes on to Done.
  const c = await ctx.workflow.prepareMerge(ctx.gateway, ctx.task.id);
  await ctx.workflow.startMerge(ctx.gateway, ctx.task.id, c);
  ctx.mergedAt(SHA_A);
});

test("a session started by hand in the step before Merge doesn't merge on its own when it reports done", async () => {
  const ctx = await depsQa();
  await ctx.report("judge", SHA_A);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "qa");
  await startSession(ctx.workflow, ctx.gateway, ctx.task.id, { provider: "codex" });
  await ctx.report("qa", SHA_A);
  await waitsForRunMerge(ctx);
});

test("Run Merge after a hand move applies the merge step's checks", async () => {
  const ctx = setup("deps-opt", optQaTracks, { deploys: false });
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN, headRefOid: SHA_A };
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "fix", { stopRunning: true, runAutomation: true });
  ctx.worktree.head = SHA_A;
  const agentId = ctx.created.findLast((c) => c.stepId === "fix")!.agentId;
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "fixed" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "qa", { stopRunning: true, runAutomation: true });
  const c = await ctx.workflow.prepareMerge(ctx.gateway, ctx.task.id);
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: [...GREEN, check("lint", "COMPLETED", "FAILURE")] };
  await assert.rejects(ctx.workflow.startMerge(ctx.gateway, ctx.task.id, c), /Checks failed: CI \/ lint/);
  assert.deepEqual(mergeCalls(ctx), []);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "merge");
});

test("after a hand move, a fresh pass from the track's first step merges on its own again", async () => {
  const ctx = await depsQa();
  await ctx.report("judge", SHA_A, "question");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "qa", { stopRunning: true, runAutomation: true });
  await ctx.report("qa", SHA_A);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "merge");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: true });
  // Judge risk sends it to Fix, whose done goes back through Wait for CI, the track's first step: a pass no hand touches.
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Look again");
  await ctx.report("judge", SHA_A, "issues");
  await ctx.report("fix", SHA_A);
  await ctx.ci(0);
  await ctx.report("judge", SHA_A);
  await ctx.report("qa", SHA_A);
  ctx.mergedAt(SHA_A);
});

test("on a track that doesn't merge, a move by hand starts the step's agent and routes its done as before", async () => {
  const ctx = setup("quick");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  const agentId = ctx.created.findLast((c) => c.stepId === "build")!.agentId;
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Built" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  assert.notEqual(ctx.store.getTask(ctx.task.id).stepId, "build");
});

test("a task created for a PR looks up that PR for good, while any other task follows the newest PR on its branch", async () => {
  const adopted = setup("deps", depsTracks);
  await startSession(adopted.workflow, adopted.gateway, adopted.task.id);
  await adopted.workflow.refreshPullRequest(adopted.gateway, adopted.task.id);
  assert.deepEqual(adopted.github.numbers, [42]);

  const other = setup("quick");
  await startSession(other.workflow, other.gateway, other.task.id);
  await other.workflow.refreshPullRequest(other.gateway, other.task.id);
  assert.deepEqual(other.github.numbers, [undefined]);
});

test("a merge step refuses a PR retargeted onto another base than the one its task was created for", async () => {
  const ctx = await judgedLowRisk((ctx) => void (ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, baseRefName: "release/2" }));
  assert.deepEqual(mergeCalls(ctx), []);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Not merged on its own: PR #42 is based on release/2 now, not main, the base its task was created for"));
});

test("a move onto a track that merges PRs on its own, from another track, is refused and changes nothing", async () => {
  const ctx = setup("quick", depsTracks);
  await assert.rejects(ctx.workflow.move(ctx.gateway, ctx.task.id, "judge", { stopRunning: true, runAutomation: true, trackId: "deps" }), /Deps merges PRs on its own, so its tasks come only from PRs it adopts/);
  const task = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([task.trackId, task.stepId], ["quick", "backlog"]);
  assert.equal(ctx.created.length, 0);
});

test("a merge step refuses a task that wasn't created for a PR, such as one moved in from another track", async () => {
  const ctx = setup("quick", depsTracks);
  ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "open" });
  ctx.worktree.head = MERGE_SHA;
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN };
  // Not by a move, which refuses a merging track: a task started there afresh would otherwise merge on its own.
  ctx.store.moveTask(ctx.task.id, "backlog", "workflow", "deps");
  await ctx.workflow.startFirstStep(ctx.gateway, ctx.task.id);
  const judge = ctx.created.at(-1)!.agentId;
  ctx.workflow.reportOutcome(judge, { kind: "done", message: "Low risk" });
  await ctx.workflow.onTurnEnded(ctx.gateway, judge, "t1", completed, null);
  assert.deepEqual(mergeCalls(ctx), []);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Not merged on its own: the task wasn't created for a PR, so no PR is its to merge"));
});

test("a task dragged out of Done after its PR reopened stays where it was put; with the PR still closed the next sweep sends it back", async () => {
  for (const state of ["open", "closed"] as const) {
    const ctx = setup("deps", depsTracks);
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: false });
    ctx.store.recordPullRequest(ctx.task.id, { number: 42, url: PR_URL, state: "closed" });
    await ctx.workflow.endClosedPrTasks(ctx.gateway);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
    ctx.pulls.set(42, { state, headSha: MERGE_SHA, baseBranch: "main" });
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: false });
    assert.deepEqual(ctx.pullLookups.at(-1), { projectPath: "/repo", number: 42 });
    await ctx.workflow.endClosedPrTasks(ctx.gateway);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, state === "open" ? "review" : "done", state);
  }
});

/** Deps, merging only Dependabot's PRs. */
const dependabotOnly = trackSource<PromptedTrack>(depsTracks.list().map((t) => (t.id === "deps" ? { ...t, merges: { authors: ["app/dependabot"] } } : t)));

test("a merge step merges only a PR whose author is on the track's list, matched whatever the case; without a list, anyone's", async () => {
  const judged = async (tracks: TrackSource<PromptedTrack>, login: string) => {
    const ctx = setup("deps", tracks);
    ctx.worktree.head = MERGE_SHA;
    ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN, author: { login } };
    const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
    ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Low risk" });
    await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
    return ctx;
  };
  const foreign = await judged(dependabotOnly, "octocat");
  assert.deepEqual(mergeCalls(foreign), []);
  assert.ok(foreign.store.events(foreign.task.id).some((e) => e.summary === "Not merged on its own: PR #42 is by octocat, and Deps merges only PRs by app/dependabot"));
  assert.equal(mergeCalls(await judged(dependabotOnly, "App/Dependabot")).length, 1);
  assert.equal(mergeCalls(await judged(depsTracks, "octocat")).length, 1);
});

// --- The judged commit (FEAT-460): every agent step passing the task on to the merge step reported done at it ---

/** The Dependabot template's shape: Wait for CI → Fix ⟲, Judge risk → QA → Merge, and Review. */
const judgedTracks = trackSource<PromptedTrack>([
  ...BUILTIN_PROMPTED_TRACKS,
  parseTrack({
    id: "deps-qa",
    name: "Deps QA",
    merges: true,
    steps: [
      { id: "wait-ci", name: "Wait for CI", script: "gh pr checks", routes: { done: "judge", issues: "fix" } },
      { id: "fix", name: "Fix", exit: "auto", prompt: "Fix", routes: { done: "wait-ci", issues: "review" } },
      { id: "judge", name: "Judge risk", exit: "auto", prompt: "Judge", routes: { question: "review", issues: "fix" } },
      { id: "qa", name: "QA", exit: "auto", prompt: "QA", routes: { issues: "fix" } },
      { id: "merge", name: "Merge", merge: true, routes: { done: "done", issues: "review" } },
      { id: "review", name: "Review", changes: "judge" },
    ],
  }),
]);

const SHA_A = "aaaaaaa000000000000000000000000000000000";
const SHA_B = "bbbbbbb000000000000000000000000000000000";

/**
 * A Deps QA task whose PR #42 is green, started and in Judge risk once Wait for CI passed (or still in Wait for CI,
 * with `fromCi`). Never moved by hand: a hand move would hold the merge for Run Merge.
 */
async function depsQa(fromCi = false) {
  const ctx = setup("deps-qa", judgedTracks);
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN, headRefOid: SHA_A };
  await ctx.workflow.startFirstStep(ctx.gateway, ctx.task.id);
  if (!fromCi) {
    ctx.runner.finish(ctx.runner.last(), 0);
    await ctx.workflow.reconcileDeploys(ctx.gateway);
  }
  let turns = 0;
  /** The step's agent reports `kind` with the worktree at `head`. */
  const report = async (stepId: string, head: string | null, kind: "done" | "issues" | "question" = "done") => {
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, stepId, ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"));
    ctx.worktree.head = head;
    const agentId = ctx.created.findLast((c) => c.stepId === stepId)!.agentId;
    ctx.workflow.reportOutcome(agentId, { kind, message: `${stepId} ${kind}` });
    await ctx.workflow.onTurnEnded(ctx.gateway, agentId, `t${++turns}`, completed, null);
  };
  const ci = async (code: number) => {
    ctx.runner.finish(ctx.runner.last(), code);
    await ctx.workflow.reconcileDeploys(ctx.gateway);
  };
  const refusedWith = (reason: string) => {
    assert.deepEqual(mergeCalls(ctx), []);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
    assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === `Not merged on its own: ${reason}`), ctx.store.events(ctx.task.id).map((e) => e.summary).join("\n"));
    // Review's handoff is the reason.
    assert.equal(ctx.store.previousOutcome(ctx.task.id), reason);
  };
  const mergedAt = (sha: string) => {
    assert.deepEqual(mergeCalls(ctx).map((c) => c.args), [["pr", "merge", "42", "--merge", "--match-head-commit", sha]]);
    assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
  };
  return { ...ctx, report, ci, refusedWith, mergedAt };
}

test("Judge risk and QA done at the same commit: the merge step merges at it", async () => {
  const ctx = await depsQa();
  await ctx.report("judge", SHA_A);
  await ctx.report("qa", SHA_A);
  ctx.mergedAt(SHA_A);
});

test("a commit QA made after Judge risk refuses the merge, and Review gets the reason", async () => {
  const ctx = await depsQa();
  await ctx.report("judge", SHA_A);
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, headRefOid: SHA_B };
  await ctx.report("qa", SHA_B);
  ctx.refusedWith("Judge risk reported done at aaaaaaa, QA at bbbbbbb");
});

test("a push after QA refuses the merge", async () => {
  const ctx = await depsQa();
  await ctx.report("judge", SHA_A);
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, headRefOid: SHA_B };
  await ctx.report("qa", SHA_A);
  ctx.refusedWith("PR #42's head moved since it was judged (judged aaaaaaa, now bbbbbbb)");
});

test("Fix, then Wait for CI, then Judge risk and QA all at one commit merge: a script step's result is passed over", async () => {
  const ctx = await depsQa(true);
  await ctx.ci(1);
  await ctx.report("fix", SHA_A);
  await ctx.ci(0);
  await ctx.report("judge", SHA_A);
  await ctx.report("qa", SHA_A);
  ctx.mergedAt(SHA_A);
});

test("a rebase between Fix and Judge risk refuses the merge", async () => {
  const ctx = await depsQa(true);
  await ctx.ci(1);
  await ctx.report("fix", SHA_B);
  await ctx.ci(0);
  await ctx.report("judge", SHA_A);
  await ctx.report("qa", SHA_A);
  ctx.refusedWith("Fix reported done at bbbbbbb, Judge risk at aaaaaaa");
});

test("after a refused merge, a new round at a new commit merges: the dones before the refusal don't count", async () => {
  const ctx = await depsQa();
  await ctx.report("judge", SHA_A);
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, headRefOid: SHA_B };
  await ctx.report("qa", SHA_B);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  await ctx.workflow.requestChanges(ctx.gateway, ctx.task.id, "Judge it again");
  await ctx.report("judge", SHA_B);
  await ctx.report("qa", SHA_B);
  ctx.mergedAt(SHA_B);
});

test("a step whose commit couldn't be read refuses the merge", async () => {
  const ctx = await depsQa();
  await ctx.report("judge", null);
  await ctx.report("qa", SHA_A);
  ctx.refusedWith("couldn't read the commit Judge risk reported done at");
});

test("the commit is recorded at every agent done, on a track that doesn't merge too, and changes nothing there", async () => {
  const ctx = setup("quick");
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.worktree.head = SHA_A;
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Built" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  assert.deepEqual(ctx.store.judgedCommit(ctx.task.id), { sha: SHA_A });
  assert.notEqual(ctx.store.getTask(ctx.task.id).stepId, "build");
});

test("the commit is the one done was reported at: a commit before the turn end is routed doesn't move it", async () => {
  const ctx = setup("quick");
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.worktree.head = SHA_A;
  await ctx.workflow.reportOutcomeAndRecordHead(async () => ctx.gateway, agentId, { kind: "done", message: "Built" });
  ctx.worktree.head = SHA_B;
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  assert.deepEqual(ctx.store.judgedCommit(ctx.task.id), { sha: SHA_A });
});

test("a second done in the same turn records the commit it was reported at", async () => {
  const ctx = setup("quick");
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.worktree.head = SHA_A;
  await ctx.workflow.reportOutcomeAndRecordHead(async () => ctx.gateway, agentId, { kind: "done", message: "Built" });
  ctx.worktree.head = SHA_B;
  await ctx.workflow.reportOutcomeAndRecordHead(async () => ctx.gateway, agentId, { kind: "done", message: "Built, and fixed a typo" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  assert.deepEqual(ctx.store.judgedCommit(ctx.task.id), { sha: SHA_B });
});

test("two overlapping dones record the second's commit, whichever commit read finishes first", async () => {
  const ctx = setup("quick");
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  // Each commit read waits until the test lets it finish.
  const held: (() => void)[] = [];
  const slow: AgentGateway = { ...ctx.gateway, readWorktree: async (...args) => {
    const state = await ctx.gateway.readWorktree(...args);
    await new Promise<void>((resolve) => held.push(resolve));
    return state;
  } };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  ctx.worktree.head = SHA_A;
  const first = ctx.workflow.reportOutcomeAndRecordHead(async () => slow, agentId, { kind: "done", message: "Built" });
  await tick();
  ctx.worktree.head = SHA_B;
  const second = ctx.workflow.reportOutcomeAndRecordHead(async () => slow, agentId, { kind: "done", message: "Built, and fixed a typo" });
  await tick();
  held.shift()!();
  await first;
  held.shift()!();
  await second;
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  assert.deepEqual(ctx.store.judgedCommit(ctx.task.id), { sha: SHA_B });
});

test("a task moved into a merge step by hand never merges, with or without the step's automation, and reads that the merge didn't run", async () => {
  for (const runAutomation of [false, true]) {
    const ctx = setup("deps", depsTracks);
    ctx.worktree.head = MERGE_SHA;
    ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN };
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "merge", { stopRunning: true, runAutomation });
    assert.deepEqual(mergeCalls(ctx), [], `runAutomation ${runAutomation}`);
    assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Merge didn't run");
  }
});

test("a task found in a merge step after a restart doesn't merge on its own", async () => {
  const ctx = setup("deps", depsTracks);
  ctx.store.moveTask(ctx.task.id, "merge", "workflow");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.deepEqual(mergeCalls(ctx), []);
  assert.equal(ctx.store.getTask(ctx.task.id).ball.reason, "Merge didn't run");
});

// --- Run Merge (FEAT-460): a merge step that didn't run merges once you confirm, by the same checks ---

/** A Deps QA task moved by hand into Merge right after QA's done at SHA_A, which reached it in Review and didn't route. */
async function movedFromQa() {
  const ctx = await depsQa();
  await ctx.report("judge", SHA_A);
  const qa = ctx.created.findLast((c) => c.stepId === "qa")!.agentId;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: false, runAutomation: false });
  ctx.workflow.reportOutcome(qa, { kind: "done", message: "Looks fine" });
  await ctx.workflow.onTurnEnded(ctx.gateway, qa, "tq", completed, null);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "merge", { stopRunning: true, runAutomation: true });
  assert.deepEqual(mergeCalls(ctx), []);
  return ctx;
}

test("Run Merge on a task moved into a merge step by hand right after QA's done shows the PR, its base and the judged commit, merges at it and goes on to Done", async () => {
  const ctx = await movedFromQa();
  const c = await ctx.workflow.prepareMerge(ctx.gateway, ctx.task.id);
  assert.deepEqual([c.mergeStep, c.prNumber, c.baseBranch, c.headSha, c.method, c.blockedReason], [true, 42, "main", SHA_A, "merge", null]);
  await ctx.workflow.startMerge(ctx.gateway, ctx.task.id, c);
  ctx.mergedAt(SHA_A);
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Merged PR #42 (merge)"));
});

test("Run Merge refuses a merge whose checks changed since you confirmed, leaving the task where it is", async () => {
  const ctx = await movedFromQa();
  const c = await ctx.workflow.prepareMerge(ctx.gateway, ctx.task.id);
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: [...GREEN, check("lint", "COMPLETED", "FAILURE")] };
  await assert.rejects(ctx.workflow.startMerge(ctx.gateway, ctx.task.id, c), /Checks failed: CI \/ lint/);
  assert.deepEqual(mergeCalls(ctx), []);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "merge");
});

test("Run Merge's confirmation, on a task moved into a merge step from Backlog, reads that no step judged the PR, and Merge refuses", async () => {
  const ctx = setup("deps", depsTracks);
  ctx.ghCli.gh.pr = { ...ctx.ghCli.gh.pr, statusCheckRollup: GREEN };
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "merge", { stopRunning: true, runAutomation: false });
  const c = await ctx.workflow.prepareMerge(ctx.gateway, ctx.task.id);
  assert.deepEqual([c.mergeStep, c.prNumber, c.baseBranch, c.blockedReason], [true, 42, "main", "no step judged this PR"]);
  await assert.rejects(ctx.workflow.startMerge(ctx.gateway, ctx.task.id, { headSha: c.headSha, baseBranch: "main", method: "merge" }), /no step judged this PR/);
  assert.deepEqual(mergeCalls(ctx), []);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "merge");
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "Not merged: no step judged this PR"));
});

test("Merge PR is still a human step's only: a step that's neither has none", async () => {
  const ctx = setup("deps", depsTracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "judge", { stopRunning: true, runAutomation: false });
  await assert.rejects(ctx.workflow.prepareMerge(ctx.gateway, ctx.task.id), /Judge risk has no Merge PR/);
});

// --- A PR closed without merging ends its task, on a track that merges on its own (FEAT-430) ---

/** Deps with Wait for CI (a script step) first, routing red CI to Judge risk. */
const depsCiTracks = trackSource<PromptedTrack>([
  ...depsTracks.list(),
  parseTrack({
    id: "deps-ci",
    name: "Deps CI",
    merges: true,
    steps: [
      { id: "wait-ci", name: "Wait for CI", script: "gh pr checks", routes: { issues: "judge" } },
      { id: "judge", name: "Judge risk", exit: "auto", prompt: "Judge", routes: { question: "review", issues: "review" } },
      { id: "review", name: "Review" },
    ],
  }),
]);

const closedPr = { number: 206, url: "https://github.com/o/r/pull/206", state: "closed" as const };

test("a closed PR ends its task on a track that merges on its own: the agent stops, the task goes to Done and Done's actions run", async () => {
  const ctx = setup("deps", depsTracks);
  ctx.store.recordPullRequest(ctx.task.id, { ...closedPr, state: "open" });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.store.recordPullRequest(ctx.task.id, closedPr);
  await ctx.workflow.endClosedPrTasks(ctx.gateway);
  assert.deepEqual(ctx.stopped, [agentId]);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
  // The stopped agent's turn ends as canceled, as Paseo reports it; Done's cleanup waited for that.
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", { kind: "canceled" }, null);
  assert.deepEqual(ctx.archived, ["wks_1"], "Done archived the workspace");
  assert.ok(ctx.store.events(ctx.task.id).some((e) => e.summary === "PR #206 closed without merging"));
  await ctx.workflow.endClosedPrTasks(ctx.gateway);
  assert.deepEqual(ctx.archived, ["wks_1"], "a second sweep does nothing");
});

test("a closed PR stops a running script step as it ends the task", async () => {
  const ctx = setup("deps-ci", depsCiTracks);
  ctx.store.recordPullRequest(ctx.task.id, { ...closedPr, state: "open" });
  await ctx.workflow.startFirstStep(ctx.gateway, ctx.task.id);
  const run = ctx.runner.last();
  ctx.store.recordPullRequest(ctx.task.id, closedPr);
  await ctx.workflow.endClosedPrTasks(ctx.gateway);
  assert.deepEqual(ctx.runner.stopped, [run]);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
});

test("a closed PR leaves alone tasks on other tracks, in Backlog, archived or merging", async () => {
  const feature = await reachTest();
  feature.store.recordPullRequest(feature.task.id, closedPr);
  await feature.workflow.endClosedPrTasks(feature.gateway);
  assert.equal(feature.store.getTask(feature.task.id).stepId, "test", "a track without merges");

  const backlog = setup("deps", depsTracks);
  backlog.store.recordPullRequest(backlog.task.id, closedPr);
  await backlog.workflow.endClosedPrTasks(backlog.gateway);
  assert.equal(backlog.store.getTask(backlog.task.id).stepId, "backlog");

  const archived = setup("deps", depsTracks);
  await archived.workflow.move(archived.gateway, archived.task.id, "review", { stopRunning: true, runAutomation: false });
  archived.store.recordPullRequest(archived.task.id, closedPr);
  archived.store.archiveTask(archived.task.id, "you");
  await archived.workflow.endClosedPrTasks(archived.gateway);
  assert.equal(archived.store.getTask(archived.task.id).stepId, "review");

  // A merge in flight decides where its task goes, whatever a lookup said meanwhile.
  const merging = setup("deps", depsTracks);
  merging.store.recordPullRequest(merging.task.id, { number: 42, url: PR_URL, state: "open" });
  merging.worktree.head = MERGE_SHA;
  merging.ghCli.gh.pr = { ...merging.ghCli.gh.pr, statusCheckRollup: GREEN };
  let release!: () => void;
  merging.ghCli.gh.mergeGate = new Promise((resolve) => (release = resolve));
  const { agentId } = await startSession(merging.workflow, merging.gateway, merging.task.id);
  merging.workflow.reportOutcome(agentId, { kind: "done", message: "Low risk" });
  const turn = merging.workflow.onTurnEnded(merging.gateway, agentId, "t1", { kind: "completed" }, null);
  while (!mergeCalls(merging).length) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(merging.store.getTask(merging.task.id).ball.reason, "Merging PR #42");
  merging.store.recordPullRequest(merging.task.id, { number: 42, url: PR_URL, state: "closed" });
  await merging.workflow.endClosedPrTasks(merging.gateway);
  assert.equal(merging.store.getTask(merging.task.id).stepId, "merge");
  release();
  await turn;
});

test("a sweep skips a task held by a project run, and ends it on a later sweep", async () => {
  const ctx = setup("deps", depsTracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: false });
  ctx.store.recordPullRequest(ctx.task.id, closedPr);
  const original = ctx.store.assertNoProjectRun.bind(ctx.store);
  let held = true;
  ctx.store.assertNoProjectRun = (id: string) => {
    if (held) throw new ProjectRunError("Deploy", "proj");
    original(id);
  };
  await ctx.workflow.endClosedPrTasks(ctx.gateway);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
  held = false;
  await ctx.workflow.endClosedPrTasks(ctx.gateway);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done");
});

test("a sweep reports an unexpected failure to its caller, after trying every task", async () => {
  const ctx = setup("deps", depsTracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "review", { stopRunning: true, runAutomation: false });
  ctx.store.recordPullRequest(ctx.task.id, closedPr);
  ctx.store.assertNoProjectRun = () => {
    throw new Error("disk full");
  };
  await assert.rejects(ctx.workflow.endClosedPrTasks(ctx.gateway), /disk full/);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "review");
});

// --- A task's Models section (FEAT-468): task-wide and step agent settings ---

test("an auto-advanced step agent starts with the task-wide settings; a hook pinned to its own keeps them", async () => {
  const ctx = setup("hooked", hookedTracks);
  ctx.store.setTaskModels(ctx.task.id, null, { provider: "claude", model: "opus" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  assert.deepEqual(ctx.created.at(-1)!.agent, { task: { provider: "claude", model: "opus" } });
  await finish(ctx, "done", "Built", "b1");
  assert.deepEqual(ctx.created.at(-1)!.stack, [
    { from: "own", settings: { provider: "claude", model: "haiku" } },
    { from: "task", settings: { provider: "claude", model: "opus" } },
  ]);
});

test("the composer's levels for a task include its task-wide settings", () => {
  const { workflow, store, task } = setup("loop", tunedTracks);
  store.setTaskModels(task.id, null, { provider: "claude", model: "opus" });
  assert.deepEqual(workflow.composerLevels(task.id, { mode: "plan" }), [
    { from: "pick", settings: { mode: "plan" } },
    { from: "task", settings: { provider: "claude", model: "opus" } },
    { from: "own", settings: { provider: "codex", model: "gpt-5-mini" } },
  ]);
});

test("Create and start's first agent starts on the All steps settings the task was created with", async () => {
  const ctx = setup();
  const task = ctx.store.createTask({ title: "Big one", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo", models: { provider: "claude", model: "opus" } });
  await ctx.workflow.startFirstStep(ctx.gateway, task.id);
  assert.deepEqual([ctx.created.at(-1)!.stepId, ctx.created.at(-1)!.agent.task], ["define", { provider: "claude", model: "opus" }]);
});

test("a step setting on a continues step starts a fresh agent on it; a task-wide one keeps the session continuing", async () => {
  const stepped = await startDiagnose();
  stepped.store.setTaskModels(stepped.task.id, "fix", { provider: "claude", model: "haiku" });
  await approveDiagnosis(stepped, "Root cause: BOM in the header");
  assert.equal(stepped.created.length, 2, "a new agent for Fix");
  assert.deepEqual([stepped.created.at(-1)!.stepId, stepped.created.at(-1)!.agent.step], ["fix", { provider: "claude", model: "haiku" }]);
  assert.ok(!stepped.sent.some((s) => s.agentId === stepped.diagnose), "the Diagnose session isn't continued");

  const wide = await startDiagnose();
  wide.store.setTaskModels(wide.task.id, null, { provider: "claude", model: "opus" });
  await approveDiagnosis(wide, "Root cause: BOM in the header");
  assert.equal(wide.created.length, 1, "Fix continues Diagnose");
});

test("a step setting on a continues step starts fresh on every entry, and on a rework that would have continued the source session", async () => {
  const ctx = setup("loop", loopTracks);
  const { workflow, gateway, task, store, created } = ctx;
  store.setTaskModels(task.id, "fix", { provider: "claude", model: "haiku" });
  await workflow.move(gateway, task.id, "plan", { stopRunning: true, runAutomation: false });
  const plan = await startSession(workflow, gateway, task.id);
  workflow.reportOutcome(plan.agentId, { kind: "done", message: "1. Parse files" });
  await workflow.onTurnEnded(gateway, plan.agentId, "p1", completed, null);
  await workflow.approve(gateway, task.id);
  await finish(ctx, "done", "Implemented", "b1");
  const before = created.length;
  await finish(ctx, "issues", "1. Off-by-one in pager", "r1");
  assert.equal(store.getTask(task.id).stepId, "fix");
  assert.equal(created.length, before + 1, "a fresh Fix agent, not the Build session");
  assert.deepEqual(created.at(-1)!.agent.step, { provider: "claude", model: "haiku" });

  const bug = await startDiagnose();
  bug.workflow.reportOutcome(bug.diagnose, { kind: "done", message: "Root cause: BOM" });
  await bug.workflow.onTurnEnded(bug.gateway, bug.diagnose, "d1", completed, null);
  bug.store.setTaskModels(bug.task.id, "fix", { provider: "claude", model: "haiku" });
  await bug.workflow.move(bug.gateway, bug.task.id, "test", { stopRunning: true, runAutomation: false });
  await bug.workflow.requestChanges(bug.gateway, bug.task.id, "Still broken on CRLF");
  assert.deepEqual([bug.created.length, bug.created.at(-1)!.stepId], [2, "fix"], "a fresh Fix agent, not the Diagnose session");
  const fix = bug.created.at(-1)!.agentId;
  bug.workflow.reportOutcome(fix, { kind: "done", message: "Fixed" });
  await bug.workflow.onTurnEnded(bug.gateway, fix, "f1", completed, null);
  await bug.workflow.move(bug.gateway, bug.task.id, "test", { stopRunning: true, runAutomation: false });
  const agents = bug.created.length;
  await bug.workflow.requestChanges(bug.gateway, bug.task.id, "And on LF");
  assert.equal(bug.created.length, agents, "Fix's own session continues on its old model");
  assert.equal(bug.sent.at(-1)!.agentId, fix);
});

test("a step's step setting never reaches that step's hook agents", async () => {
  const tracks = trackSource<PromptedTrack>([
    parseTrack({ id: "hooked-build", name: "Hooked build", steps: [{ id: "build", name: "Build", exit: "auto", prompt: "Build it", before: [{ agent: "Look", prompt: "Look first" }] }] }),
  ]);
  const ctx = setup("hooked-build", tracks);
  ctx.store.setTaskModels(ctx.task.id, null, { provider: "claude", model: "opus" });
  ctx.store.setTaskModels(ctx.task.id, "build", { provider: "claude", model: "haiku" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: true, runAutomation: true });
  const look = ctx.created.find((c) => c.title.endsWith(" · Look"))!;
  assert.deepEqual(look.stack, [{ from: "task", settings: { provider: "claude", model: "opus" } }]);
});
