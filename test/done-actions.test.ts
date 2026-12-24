import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { BACKLOG, DONE, trackSource, type PromptedTrack, type TrackSource } from "../shared/tracks.ts";
import { hookNext, type DoneAction } from "../shared/done-actions.ts";
import { BUILTIN_PROMPTED_TRACKS, builtinPromptedTracks } from "./fixtures/templates.ts";
import { Store } from "../server/store.ts";
import { Workflow } from "../server/workflow.ts";
import { heldBecause, holdReasons } from "../server/step-hooks.ts";
import { TrackRegistry } from "../server/tracks-registry.ts";
import type { Commands } from "../shared/qa.ts";
import { fakeGateway, fakeGh, fakeRunner, startSession, type CreatedAgent } from "./fakes.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Done actions (decision 57): what happens when a task reaches Done, on the Workflow seam with an
// in-memory Store and a fake Paseo, like the rest of the workflow tests.

function setup(trackId = "feature", tracks: TrackSource<PromptedTrack> = builtinPromptedTracks, db = new DatabaseSync(":memory:"), commands?: Commands) {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 9, 8, 0, 0, tick++)).toISOString();
  const store = new Store(db, tracks, now);
  const runner = fakeRunner();
  const clock = { now: Date.UTC(2026, 9, 8, 12) };
  const workflow = new Workflow(store, tracks, () => [], { runner: runner.runner, now: () => clock.now, gh: fakeGh().exec, ...(commands ? { project: async () => ({ state: "ok" as const, commands, prompts: {} }) } : {}) });
  const deploys = workflow.deploys;
  const fake = fakeGateway();
  const task = store.createTask({ title: "Playlist import", description: "Import playlists", trackId, projectPath: "/repo", projectName: "repo" });
  return { ...fake, store, workflow, deploys, runner, clock, task, db, tracks };
}

const completed = { kind: "completed" } as const;

/** A task whose first step's session finished: the next move decides what happens at Done. */
async function finishedWork(trackId = "feature", tracks?: TrackSource<PromptedTrack>) {
  const ctx = setup(trackId, tracks);
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  return { ...ctx, agentId };
}

/** The Feature track with Done's actions listed. */
function featureWith(done: DoneAction[], over: Partial<PromptedTrack> = {}): TrackSource<PromptedTrack> {
  const feature = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  return trackSource([{ ...feature, done, ...over }, ...BUILTIN_PROMPTED_TRACKS.filter((t) => t.id !== "feature")]);
}

const summaries = (store: Store, taskId: string) => store.events(taskId).map((e) => e.summary);

const toDone = { stopRunning: true, runAutomation: true } as const;

test("a Feature task reaching Done gets a snapshot, then its workspace is archived, and the list is done", async () => {
  const { workflow, gateway, task, store, archived, agentId } = await finishedWork();
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(archived, ["wks_1"]);
  const after = store.getTask(task.id);
  assert.equal(after.workspaceId, null);
  assert.equal(store.agent(agentId)!.state, "archived");
  assert.equal(after.ball.state, "done");
  assert.equal(after.wrapup?.state, "done");
  assert.deepEqual(summaries(store, task.id).slice(0, 3), ["Workspace cleaned up", "Snapshot: task/playlist-import @ abc1234 · PR #12 merged · 5 files +120 −30", "Moved by you: Define → Done"]);
});

test("a clean worktree with nothing running is archived on Done with nothing to click, after the snapshot", async () => {
  const { workflow, gateway, task, store, archived } = await finishedWork();
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(archived, ["wks_1"]);
  assert.equal(store.latestSnapshot(task.id)!.branch, "task/playlist-import");
  assert.equal(store.getTask(task.id).ball.reason, "Done");
});

test("an archive whose worktree read throws is held: the worktree may still be there, its work unknown", async () => {
  const ctx = await finishedWork();
  const broken = async () => {
    throw new Error("spawn git EAGAIN");
  };
  ctx.gateway.inspectWorktree = broken;
  ctx.gateway.readWorktree = broken;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.deepEqual(ctx.archived, []);
  const held = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([held.wrapup?.state, held.wrapup?.detail], ["held", "the worktree couldn't be checked"]);
});

test("an archive that would lose work is held, under Needs you, with its reason", async () => {
  const dirty = await finishedWork();
  dirty.worktree.uncommitted = 3;
  await dirty.workflow.move(dirty.gateway, dirty.task.id, "done", toDone);
  assert.deepEqual(dirty.archived, []);
  const held = dirty.store.getTask(dirty.task.id);
  assert.equal(held.wrapup?.state, "held");
  assert.equal(held.wrapup?.detail, "3 uncommitted files");
  assert.equal(held.workspaceId, "wks_1");
  assert.equal(held.ball.state, "needs_me");
  assert.equal(held.ball.reason, "Cleanup held: 3 uncommitted files");
  assert.equal(summaries(dirty.store, dirty.task.id)[0], "Cleanup held: 3 uncommitted files");

  const unpushed = await finishedWork();
  unpushed.worktree.unpushed = 1;
  await unpushed.workflow.move(unpushed.gateway, unpushed.task.id, "done", toDone);
  assert.equal(unpushed.store.getTask(unpushed.task.id).ball.reason, "Cleanup held: 1 unpushed commit");

  const running = setup();
  await startSession(running.workflow, running.gateway, running.task.id);
  await running.workflow.move(running.gateway, running.task.id, "done", { stopRunning: false, runAutomation: true });
  assert.equal(running.store.getTask(running.task.id).ball.reason, "Cleanup held: a session is still running");
  assert.deepEqual(running.archived, []);
});

test("once the task's PR has merged, commits up to its head count as pushed, but a commit added after the merge holds", async () => {
  const gone = await finishedWork();
  // The merged PR's branch is gone from origin: plain git counts its 2 commits as unpushed.
  gone.worktree.unpushed = 2;
  gone.unpushedPast.set("abc1234def5678", 0);
  await gone.workflow.move(gone.gateway, gone.task.id, "done", toDone);
  assert.deepEqual(gone.archived, ["wks_1"]);
  assert.deepEqual(gone.headReads, ["abc1234def5678"]);

  const added = await finishedWork();
  added.worktree.unpushed = 2;
  added.unpushedPast.set("abc1234def5678", 1);
  await added.workflow.move(added.gateway, added.task.id, "done", toDone);
  assert.deepEqual(added.archived, []);
  assert.equal(added.store.getTask(added.task.id).ball.reason, "Cleanup held: 1 unpushed commit");
});

test("an open PR, or a PR lookup that fails, keeps the plain unpushed count", async () => {
  const open = await finishedWork();
  open.worktree.unpushed = 2;
  open.worktree.pr = { url: "https://github.com/me/repo/pull/12", number: 12, state: "open" };
  open.unpushedPast.set("abc1234def5678", 0);
  await open.workflow.move(open.gateway, open.task.id, "done", toDone);
  assert.equal(open.store.getTask(open.task.id).wrapup?.detail, "2 unpushed commits");
  assert.deepEqual(open.headReads, []);

  const failing = await finishedWork();
  failing.worktree.unpushed = 2;
  failing.pulls.set(12, new Error("gh: offline"));
  failing.unpushedPast.set("abc1234def5678", 0);
  await failing.workflow.move(failing.gateway, failing.task.id, "done", toDone);
  assert.equal(failing.store.getTask(failing.task.id).wrapup?.detail, "2 unpushed commits");
  assert.deepEqual(failing.headReads, []);
});

test("rechecking a held archive counts past the merged PR's head too", async () => {
  const { workflow, gateway, task, archived, worktree, unpushedPast } = await finishedWork();
  worktree.unpushed = 2;
  unpushedPast.set("abc1234def5678", 1);
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(archived, []);
  unpushedPast.set("abc1234def5678", 0);
  await workflow.hooks.recheck(gateway, task.id);
  assert.deepEqual(archived, ["wks_1"]);
});

test("a held archive's rechecks reuse the merged PR's head instead of asking GitHub again", async () => {
  const { workflow, gateway, task, archived, worktree, unpushedPast, pullLookups } = await finishedWork();
  worktree.unpushed = 2;
  unpushedPast.set("abc1234def5678", 1);
  await workflow.move(gateway, task.id, "done", toDone);
  const lookups = pullLookups.length;
  await workflow.hooks.recheck(gateway, task.id);
  await workflow.hooks.recheck(gateway, task.id);
  assert.equal(pullLookups.length, lookups);
  assert.deepEqual(archived, []);
});

test("a stale open PR on the task doesn't hide the merge its snapshot saw", async () => {
  const { workflow, gateway, task, store, archived, worktree, unpushedPast } = await finishedWork();
  worktree.unpushed = 2;
  unpushedPast.set("abc1234def5678", 0);
  store.recordPullRequest(task.id, { number: 12, url: "https://github.com/me/repo/pull/12", state: "open" });
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(archived, ["wks_1"]);
});

test("hold reasons combine into one sentence; an unreadable worktree holds nothing back", () => {
  const worktree = { readable: true, uncommitted: 2, unpushed: 3 };
  assert.deepEqual(holdReasons({ worktree, runningSessions: 1, mainCheckout: false }), ["2 uncommitted files", "3 unpushed commits", "a session is still running"]);
  assert.equal(heldBecause(holdReasons({ worktree, runningSessions: 2, mainCheckout: false })), "2 uncommitted files, 3 unpushed commits and 2 sessions are still running");
  assert.deepEqual(holdReasons({ worktree: { readable: false, uncommitted: null, unpushed: null }, runningSessions: 0, mainCheckout: false }), []);
  assert.deepEqual(holdReasons({ worktree: { readable: true, uncommitted: null, unpushed: 0 }, runningSessions: 0, mainCheckout: false }), ["uncommitted changes couldn't be checked"]);
  assert.deepEqual(holdReasons({ worktree: { readable: true, uncommitted: null, unpushed: null }, runningSessions: 0, mainCheckout: false }), ["the worktree couldn't be checked"]);
  assert.deepEqual(holdReasons({ worktree, runningSessions: 0, mainCheckout: true }), [], "a main checkout's own work never holds");
});

test("an open or closed-but-unmerged PR, or a worktree git can't read, doesn't hold the archive", async () => {
  for (const state of ["open", "closed"] as const) {
    const ctx = await finishedWork();
    ctx.worktree.pr = { url: "u", number: 3, state };
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
    assert.deepEqual(ctx.archived, ["wks_1"], state);
  }
  const gone = await finishedWork();
  Object.assign(gone.worktree, { readable: false, branch: null, head: null, uncommitted: null, unpushed: null, diff: null, pr: "unknown", notes: ["Worktree: gone"] });
  await gone.workflow.move(gone.gateway, gone.task.id, "done", toDone);
  assert.deepEqual(gone.archived, ["wks_1"]);
});

test("a held archive goes ahead once a recheck finds nothing holds it; an unchanged hold isn't logged again", async () => {
  const { workflow, gateway, task, store, archived, worktree } = await finishedWork();
  worktree.unpushed = 2;
  await workflow.move(gateway, task.id, "done", toDone);
  await workflow.hooks.recheck(gateway, task.id);
  assert.deepEqual(archived, []);
  assert.equal(summaries(store, task.id).filter((s) => s.startsWith("Cleanup held")).length, 1);
  worktree.unpushed = 0;
  await workflow.hooks.recheck(gateway, task.id);
  assert.deepEqual(archived, ["wks_1"]);
  assert.equal(store.getTask(task.id).wrapup?.state, "done");
});

test("rechecking a held archive reads git only, not the PR", async () => {
  const { workflow, gateway, task, worktree, inspected, gitReads } = await finishedWork();
  worktree.unpushed = 2;
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(inspected, ["/worktrees/task"], "Done's snapshot reads the PR, and its hold reuses that read");
  assert.deepEqual(gitReads, []);
  await workflow.hooks.recheck(gateway, task.id);
  assert.deepEqual(inspected, ["/worktrees/task"]);
  assert.deepEqual(gitReads, ["/worktrees/task"]);
});

test("a held archive is rechecked when a session ends its turn, and by the reconciler", async () => {
  const turnEnd = setup();
  const { agentId } = await startSession(turnEnd.workflow, turnEnd.gateway, turnEnd.task.id);
  await turnEnd.workflow.move(turnEnd.gateway, turnEnd.task.id, "done", toDone);
  assert.equal(turnEnd.store.getTask(turnEnd.task.id).ball.reason, "Cleanup held: a session is still running");
  await turnEnd.workflow.onTurnEnded(turnEnd.gateway, agentId, "t1", { kind: "canceled" }, null);
  assert.deepEqual(turnEnd.archived, ["wks_1"]);
  assert.equal(turnEnd.store.getTask(turnEnd.task.id).ball.state, "done");

  const reconciled = await finishedWork();
  reconciled.worktree.uncommitted = 1;
  await reconciled.workflow.move(reconciled.gateway, reconciled.task.id, "done", toDone);
  reconciled.worktree.uncommitted = 0;
  await reconciled.workflow.hooks.reconcile(reconciled.gateway);
  assert.deepEqual(reconciled.archived, ["wks_1"]);
});

test("Clean up anyway archives a held workspace despite what holds it", async () => {
  const { workflow, gateway, task, store, archived, archiveForced, worktree } = await finishedWork();
  worktree.uncommitted = 3;
  await workflow.move(gateway, task.id, "done", toDone);
  await workflow.hooks.cleanUpNow(gateway, task.id);
  assert.deepEqual(archived, [], "Clean up now still runs the checks");
  await workflow.hooks.act(gateway, task.id, "force");
  assert.deepEqual(archived, ["wks_1"]);
  assert.deepEqual(archiveForced, [true], "only your Clean up anyway forces Paseo's archive");
  assert.equal(store.getTask(task.id).workspaceId, null);
});

test("an archive at Done, Clean up now and Retry never force Paseo's archive", async () => {
  const ctx = await finishedWork();
  ctx.archive.error = "Paseo didn't archive the workspace: 1 agent is still running and will be stopped.";
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.detail, "Paseo didn't archive the workspace: 1 agent is still running and will be stopped.");
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  assert.deepEqual(ctx.archiveForced, [false, false]);
  assert.equal(ctx.store.getTask(ctx.task.id).workspaceId, "wks_1", "a refused archive keeps the workspace");

  const held = await finishedWork();
  held.worktree.uncommitted = 1;
  await held.workflow.move(held.gateway, held.task.id, "done", toDone);
  held.worktree.uncommitted = 0;
  await held.workflow.hooks.cleanUpNow(held.gateway, held.task.id);
  assert.deepEqual(held.archiveForced, [false]);
});

test("Skip on a held archive finishes the list and keeps the workspace, for good", async () => {
  const { workflow, gateway, task, store, archived, worktree } = await finishedWork();
  worktree.uncommitted = 3;
  await workflow.move(gateway, task.id, "done", toDone);
  await workflow.hooks.act(gateway, task.id, "skip");
  const kept = store.getTask(task.id);
  assert.equal(kept.wrapup?.state, "done");
  assert.equal(kept.workspaceId, "wks_1");
  assert.equal(kept.ball.state, "done");
  assert.equal(summaries(store, task.id)[0], "Skipped: Archive the workspace");

  worktree.uncommitted = 0;
  await workflow.hooks.recheck(gateway, task.id);
  await workflow.hooks.reconcile(gateway);
  assert.deepEqual(archived, [], "rechecks leave a kept workspace alone");
});

test("a failed archive keeps the failed done ball and the workspace; Retry runs it again, Skip finishes the list", async () => {
  const ctx = await finishedWork();
  ctx.archive.error = "worktree is locked";
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const failed = ctx.store.getTask(ctx.task.id);
  assert.equal(failed.wrapup?.state, "failed");
  assert.equal(failed.wrapup?.detail, "worktree is locked");
  assert.equal(failed.workspaceId, "wks_1");
  assert.deepEqual(failed.ball, { state: "done", reason: "Archive the workspace failed", since: null, message: null, questions: [], replyTo: null }, "a failed action isn't under Needs you");
  assert.equal(summaries(ctx.store, ctx.task.id)[0], "Cleanup failed: worktree is locked");

  ctx.archive.error = null;
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  assert.deepEqual(ctx.archived, ["wks_1", "wks_1"]);
  assert.equal(ctx.store.getTask(ctx.task.id).workspaceId, null);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "done");

  const skipped = await finishedWork();
  skipped.gateway.archiveWorkspace = async () => {
    throw new Error("daemon unreachable");
  };
  await skipped.workflow.move(skipped.gateway, skipped.task.id, "done", toDone);
  assert.equal(skipped.store.getTask(skipped.task.id).wrapup?.detail, "daemon unreachable");
  await skipped.workflow.hooks.act(skipped.gateway, skipped.task.id, "skip");
  assert.equal(skipped.store.getTask(skipped.task.id).wrapup?.state, "done");
  assert.equal(skipped.store.getTask(skipped.task.id).workspaceId, "wks_1");
});

test("the buttons are refused where they don't apply", async () => {
  const { workflow, gateway, task, worktree } = await finishedWork();
  worktree.uncommitted = 1;
  await workflow.move(gateway, task.id, "done", toDone);
  await assert.rejects(workflow.hooks.act(gateway, task.id, "retry"), /nothing to retry/);
  await assert.rejects(workflow.hooks.act(gateway, task.id, "resume"), /nothing to resume/);
  // Without automation, so Feature's Merges cleanly doesn't run in Tests & QA.
  await workflow.move(gateway, task.id, "test", { ...toDone, runAutomation: false });
  await assert.rejects(workflow.hooks.act(gateway, task.id, "skip"), /no hooks to run/);
});

test("a track whose Done lists no actions only snapshots", async () => {
  const listed = await finishedWork("feature", featureWith([]));
  await listed.workflow.move(listed.gateway, listed.task.id, "done", toDone);
  assert.deepEqual(listed.archived, []);
  assert.equal(listed.store.getTask(listed.task.id).workspaceId, "wks_1");
});

test("moving to Done with Done's actions off only snapshots; Run remaining actions runs the list later", async () => {
  const { workflow, gateway, task, store, archived } = await finishedWork();
  await workflow.move(gateway, task.id, "done", { ...toDone, doneActions: false });
  assert.deepEqual(archived, []);
  assert.ok(store.latestSnapshot(task.id));
  const stopped = store.getTask(task.id);
  assert.equal(stopped.wrapup?.state, "stopped");
  assert.equal(stopped.wrapup?.detail, "Not run: moved with Done's actions off");
  assert.equal(stopped.ball.state, "done");
  assert.equal(stopped.workspaceId, "wks_1");

  await workflow.hooks.act(gateway, task.id, "resume");
  assert.deepEqual(archived, ["wks_1"]);
  assert.equal(store.getTask(task.id).wrapup?.state, "done");
});

test("leaving Done mid-list drops the rest; coming back runs the whole list again, quietly where there's nothing to do", async () => {
  const { workflow, gateway, task, store, worktree, archived } = await finishedWork();
  worktree.uncommitted = 1;
  await workflow.move(gateway, task.id, "done", toDone);
  assert.equal(store.getTask(task.id).wrapup?.state, "held");
  await workflow.move(gateway, task.id, "test", { stopRunning: true, runAutomation: false });
  assert.equal(store.getTask(task.id).wrapup, null);
  assert.equal(store.getTask(task.id).ball.reason, "Ready for you: Tests & QA");
  assert.deepEqual(store.openWrapupTaskIds(), []);

  worktree.uncommitted = 0;
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(archived, ["wks_1"]);
  // Without automation: Tests & QA's hook would create a workspace again.
  await workflow.move(gateway, task.id, "test", { stopRunning: true, runAutomation: false });
  const before = summaries(store, task.id).length;
  await workflow.move(gateway, task.id, "done", toDone);
  assert.equal(store.getTask(task.id).wrapup?.state, "done", "the workspace is already gone: nothing to do");
  assert.equal(summaries(store, task.id).length, before + 1, "only the move is recorded");
});

test("a built-in action a restart cut short runs again on the next reconcile", async () => {
  const first = await finishedWork();
  first.worktree.uncommitted = 1;
  await first.workflow.move(first.gateway, first.task.id, "done", toDone);
  // As if the tracker stopped mid-archive: the list was running its archive.
  const wrapup = first.store.currentWrapup(first.task.id)!;
  first.store.updateWrapup(wrapup.id, { state: "running", detail: null });
  first.worktree.uncommitted = 0;

  const restarted = new Workflow(first.store, first.tracks, () => [], { runner: first.runner.runner, now: () => first.clock.now });
  await restarted.hooks.reconcile(first.gateway);
  assert.deepEqual(first.archived, ["wks_1"]);
  assert.equal(first.store.getTask(first.task.id).wrapup?.state, "done");
});

test("a recheck and Clean up anyway at the same time archive once", async () => {
  const { workflow, gateway, task, archived, archive, worktree } = await finishedWork();
  worktree.uncommitted = 1;
  await workflow.move(gateway, task.id, "done", toDone);
  worktree.uncommitted = 0;
  let release!: () => void;
  archive.gate = new Promise((resolve) => (release = resolve));
  const recheck = workflow.hooks.recheck(gateway, task.id);
  const force = workflow.hooks.act(gateway, task.id, "force").catch(() => undefined);
  release();
  await Promise.all([recheck, force]);
  assert.deepEqual(archived, ["wks_1"]);
});

/** A task that reached Done before snapshots and Done actions existed: it still has its workspace and a finished session. */
async function doneBeforeFeature(trackId = "feature") {
  const ctx = setup(trackId);
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  ctx.store.moveTask(ctx.task.id, "done");
  return { ...ctx, agentId };
}

test("Clean up now archives the workspace in Paseo and the task forgets it", async () => {
  const { workflow, gateway, task, store, archived, agentId } = await doneBeforeFeature();
  await workflow.hooks.cleanUpNow(gateway, task.id);
  assert.deepEqual(archived, ["wks_1"]);
  const after = store.getTask(task.id);
  assert.equal(after.workspaceId, null);
  assert.equal(store.workspaceDir(task.id), null);
  assert.equal(after.ball.state, "done");
  assert.equal(store.agent(agentId)!.state, "archived");
  assert.equal(summaries(store, task.id)[0], "Workspace cleaned up");
});

test("a second Clean up now while one is running doesn't archive twice", async () => {
  const { workflow, gateway, task, archived, archive } = await doneBeforeFeature();
  let release!: () => void;
  archive.gate = new Promise((resolve) => (release = resolve));
  const first = workflow.hooks.cleanUpNow(gateway, task.id);
  const second = workflow.hooks.cleanUpNow(gateway, task.id);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(archived, ["wks_1"]);
});

test("a task that reached Done before snapshots existed gets one before Clean up now archives", async () => {
  const { workflow, gateway, task, store } = await doneBeforeFeature();
  assert.equal(store.latestSnapshot(task.id), null);
  await workflow.hooks.cleanUpNow(gateway, task.id);
  assert.equal(store.latestSnapshot(task.id)!.branch, "task/playlist-import");
  assert.deepEqual(
    store.events(task.id).slice(0, 2).map((e) => e.kind),
    ["cleanup", "snapshot"],
  );
});

test("Clean up now is only for Done tasks", async () => {
  const { workflow, gateway, task } = setup();
  await assert.rejects(workflow.hooks.cleanUpNow(gateway, task.id), /Only Done tasks/);
});

test("a workspace archived by hand in Paseo is forgotten by its task", async () => {
  const { workflow, task, store, agentId } = await doneBeforeFeature();
  workflow.hooks.workspaceArchived("wks_1");
  assert.equal(store.getTask(task.id).workspaceId, null);
  assert.equal(store.agent(agentId)!.state, "archived");
  assert.equal(summaries(store, task.id)[0], "Workspace archived in Paseo");
  workflow.hooks.workspaceArchived("wks_unknown");
});

test("Archive the sessions archives every session and keeps the worktree, bound to the task", async () => {
  const { workflow, gateway, task, store, archived, archivedAgents, agentId, worktree } = await finishedWork("feature", featureWith([{ kind: "archive-sessions" }]));
  worktree.uncommitted = 2;
  store.attachAgent({ taskId: task.id, agentId: "adhoc-1", stepId: null, role: "adhoc", title: "Side question", state: "finished" });
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(archived, []);
  assert.deepEqual(archivedAgents.sort(), [agentId, "adhoc-1"].sort(), "uncommitted work stays in the worktree, so it holds nothing");
  const kept = store.getTask(task.id);
  assert.equal(kept.workspaceId, "wks_1");
  assert.equal(kept.wrapup?.state, "done");
  assert.equal(store.agent(agentId)!.state, "archived");
  assert.equal(summaries(store, task.id)[0], "Sessions archived; workspace kept");
});

/** A Research task (main checkout) at Decide: its Research session finished, plus an ad-hoc session. */
async function researchAtDecide() {
  const ctx = setup("research");
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  ctx.store.attachAgent({ taskId: ctx.task.id, agentId: "adhoc-1", stepId: null, role: "adhoc", title: "Side question", state: "finished" });
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Use SQLite" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  await ctx.workflow.approve(ctx.gateway, ctx.task.id);
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "decide");
  return { ...ctx, agentId };
}

test("Research archives its own sessions, never the shared workspace, takes no snapshot and forgets the workspace", async () => {
  const { workflow, gateway, task, store, archived, archivedAgents, inspected, agentId } = await researchAtDecide();
  await workflow.completeHumanStep(gateway, task.id);
  assert.equal(store.getTask(task.id).stepId, "done");
  assert.deepEqual(archived, []);
  assert.deepEqual(inspected, []);
  assert.deepEqual(archivedAgents.sort(), ["adhoc-1", agentId].sort());
  assert.equal(store.latestSnapshot(task.id), null);
  assert.equal(store.getTask(task.id).workspaceId, null);
  assert.equal(store.getTask(task.id).wrapup?.state, "done");
  assert.equal(summaries(store, task.id)[0], "Sessions archived");
});

test("on a main checkout only a running session holds the archive", async () => {
  const { workflow, gateway, task, store, archivedAgents, worktree } = await researchAtDecide();
  worktree.uncommitted = 4;
  worktree.unpushed = 2;
  store.attachAgent({ taskId: task.id, agentId: "adhoc-2", stepId: null, role: "adhoc", title: "Still going", state: "working" });
  await workflow.completeHumanStep(gateway, task.id);
  assert.equal(store.getTask(task.id).ball.reason, "Cleanup held: a session is still running");
  assert.deepEqual(archivedAgents, []);
  await workflow.onTurnEnded(gateway, "adhoc-2", "a1", completed, null);
  assert.equal(archivedAgents.length, 3);
});

test("a session that can't be archived fails the main-checkout archive and keeps the workspace", async () => {
  const { workflow, gateway, task, store, agentArchiveFailures } = await researchAtDecide();
  agentArchiveFailures.set("adhoc-1", "agent not found");
  await workflow.completeHumanStep(gateway, task.id);
  assert.equal(store.getTask(task.id).wrapup?.state, "failed");
  assert.equal(store.getTask(task.id).wrapup?.detail, "agent not found");
  assert.equal(store.getTask(task.id).workspaceId, "wks_1");
});

test("after its sessions are archived a main-checkout task's next session starts on the main checkout again", async () => {
  const { workflow, gateway, task, created } = await researchAtDecide();
  await workflow.completeHumanStep(gateway, task.id);
  await workflow.move(gateway, task.id, "research", toDone);
  const next = created.at(-1)!;
  assert.equal(next.stepId, "research");
  assert.equal(next.workspaceId, null);
  assert.equal(next.checkoutBranch, undefined);
  assert.equal(next.base, undefined);
});

test("a main-checkout task moved to a worktree track never archives the shared workspace on Done", async () => {
  const { workflow, gateway, task, store, archived, archivedAgents, inspected } = setup("research");
  const first = await startSession(workflow, gateway, task.id);
  await workflow.onTurnEnded(gateway, first.agentId, "t1", completed, null);
  await workflow.move(gateway, task.id, "build", { trackId: "feature", ...toDone });
  assert.equal(store.workspaceDir(task.id), null);
  const build = store.agentsForTask(task.id).find((a) => a.stepId === "build")!;
  await workflow.onTurnEnded(gateway, build.agentId, "t2", completed, null);
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(archived, []);
  assert.deepEqual(inspected, []);
  assert.equal(store.latestSnapshot(task.id), null);
  assert.deepEqual(archivedAgents.sort(), [first.agentId, build.agentId].sort());
  assert.equal(summaries(store, task.id)[0], "Sessions archived");
});

test("a worktree task moved to a main-checkout track still gets its snapshot and its worktree archived on Done", async () => {
  const { workflow, gateway, task, store, archived, inspected } = setup("feature");
  const { agentId } = await startSession(workflow, gateway, task.id);
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  await workflow.move(gateway, task.id, "done", { trackId: "research", ...toDone });
  assert.deepEqual(inspected, ["/worktrees/task"]);
  assert.ok(store.latestSnapshot(task.id));
  assert.deepEqual(archived, ["wks_1"]);
  assert.equal(store.getTask(task.id).workspaceId, null);
});

test("a held worktree archive still counts unpushed work after a move to a main-checkout track", async () => {
  const { workflow, gateway, task, store, archived, worktree } = setup("feature");
  const { agentId } = await startSession(workflow, gateway, task.id);
  await workflow.onTurnEnded(gateway, agentId, "t1", completed, null);
  worktree.unpushed = 2;
  await workflow.move(gateway, task.id, "done", { trackId: "research", ...toDone });
  assert.deepEqual(archived, []);
  assert.equal(store.getTask(task.id).wrapup?.detail, "2 unpushed commits");
});

test("a task moved into another track's Done runs that track's list", async () => {
  const tracks = trackSource([
    ...BUILTIN_PROMPTED_TRACKS,
    { id: "keep", name: "Keep", description: "", workspace: "worktree", done: [{ kind: "archive-sessions" }], steps: [BACKLOG, { id: "build", name: "Build", exit: "auto", agent: true, prompt: "Build" }, DONE] },
  ]);
  const { workflow, gateway, task, store, archived } = await finishedWork("feature", tracks);
  await workflow.move(gateway, task.id, "done", { trackId: "keep", ...toDone });
  assert.deepEqual(archived, []);
  assert.equal(store.getTask(task.id).workspaceId, "wks_1");
  assert.equal(store.getTask(task.id).trackId, "keep");
});

/** Tracks from a real tracks folder holding `files`. */
function folder(files: Record<string, string>): TrackRegistry {
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return new TrackRegistry(dir);
}

test("a track file's Done before decides Done: archive-sessions keeps the worktree, before: [] only snapshots", async () => {
  const steps = "columns:\n  - { id: define, name: Define, exit: auto }\n  - { id: build, name: Build, exit: auto }\n";
  const sessions = await finishedWork("feature", folder({ "feature.yaml": `id: feature\n${steps}  - id: done\n    before:\n      - builtin: archive-sessions\n` }));
  await sessions.workflow.move(sessions.gateway, sessions.task.id, "done", toDone);
  assert.deepEqual(sessions.archived, []);
  assert.equal(sessions.store.getTask(sessions.task.id).workspaceId, "wks_1");
  assert.equal(sessions.store.agent(sessions.agentId)!.state, "archived");

  const nothing = await finishedWork("feature", folder({ "feature.yaml": `id: feature\n${steps}  - id: done\n    before: []\n` }));
  await nothing.workflow.move(nothing.gateway, nothing.task.id, "done", toDone);
  assert.deepEqual(nothing.archived, []);
  assert.equal(nothing.store.agent(nothing.agentId)!.state, "finished");
  assert.ok(nothing.store.latestSnapshot(nothing.task.id));
});

test("a customized Feature file without a done entry still archives the workspace", async () => {
  const ctx = await finishedWork("feature", folder({ "feature.yaml": "id: feature\nname: My features\n" }));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.deepEqual(ctx.archived, ["wks_1"]);
});

// --- Delete the branch ---

const deletesBranch = (over: Partial<{ local: boolean; remote: boolean }> = {}) => featureWith([{ kind: "archive-workspace" }, { kind: "delete-branch", local: true, remote: true, ...over }]);

test("with its PR merged at the branch's head, the branch is deleted locally and on origin, from the project checkout", async () => {
  const { workflow, gateway, task, store, deletions, pullLookups } = await finishedWork("feature", deletesBranch());
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(pullLookups, [{ projectPath: "/repo", number: 12 }]);
  assert.deepEqual(deletions, [
    { projectPath: "/repo", branch: "task/playlist-import", side: "local", expectedHead: "abc1234def5678" },
    { projectPath: "/repo", branch: "task/playlist-import", side: "remote", expectedHead: "abc1234def5678" },
  ]);
  assert.deepEqual(summaries(store, task.id).slice(0, 2), ["Deleted the remote branch task/playlist-import", "Deleted the local branch task/playlist-import"]);
  assert.equal(store.getTask(task.id).wrapup?.state, "done");
});

test("a PR stacked on the branch is moved onto the merged PR's base, read from GitHub, before the remote branch is deleted", async () => {
  const ctx = await finishedWork("feature", deletesBranch());
  ctx.pulls.set(12, { state: "merged", headSha: "abc1234def5678", baseBranch: "release/2" });
  ctx.stacked.set(9, "task/playlist-import");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.deepEqual(ctx.closedByDelete, [], "GitHub closed the stacked PR");
  assert.deepEqual(ctx.retargets, [{ projectPath: "/repo", number: 9, base: "release/2" }]);
  assert.deepEqual(summaries(ctx.store, ctx.task.id).slice(0, 3), [
    "Deleted the remote branch task/playlist-import",
    "Retargeted PR #9 onto release/2 before deleting task/playlist-import",
    "Deleted the local branch task/playlist-import",
  ]);
});

test("a stacked PR that can't be moved keeps the remote branch; the local one still goes", async () => {
  const ctx = await finishedWork("feature", deletesBranch());
  ctx.stacked.set(9, "task/playlist-import");
  ctx.stacked.set(10, "task/playlist-import");
  ctx.retargetFailures.set(10, new Error("HTTP 403"));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.equal(ctx.stacked.get(10), "task/playlist-import");
  assert.deepEqual(ctx.closedByDelete, []);
  assert.equal(summaries(ctx.store, ctx.task.id)[0], "Kept the remote branch task/playlist-import: PR #10 is still based on it (couldn't move it onto main: HTTP 403)");
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "done");
});

test("a remote branch pushed to after the merge is kept, and the PRs stacked on it stay on it", async () => {
  const ctx = await finishedWork("feature", deletesBranch());
  ctx.stacked.set(9, "task/playlist-import");
  ctx.deletion.set("remote", { result: "skipped", reason: "it has moved since the PR merged" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.deepEqual(ctx.retargets, []);
  assert.equal(ctx.stacked.get(9), "task/playlist-import");
  assert.equal(summaries(ctx.store, ctx.task.id)[0], "Kept the remote branch task/playlist-import: it has moved since the PR merged");
});

test("only the ticked side is deleted", async () => {
  const local = await finishedWork("feature", deletesBranch({ remote: false }));
  await local.workflow.move(local.gateway, local.task.id, "done", toDone);
  assert.deepEqual(local.deletions.map((d) => d.side), ["local"]);
  const remote = await finishedWork("feature", deletesBranch({ local: false }));
  await remote.workflow.move(remote.gateway, remote.task.id, "done", toDone);
  assert.deepEqual(remote.deletions.map((d) => d.side), ["remote"]);
});

test("an open or closed PR, or none, deletes nothing: a note, and the list carries on", async () => {
  for (const [state, note] of [
    ["open", "Delete the branch skipped: PR #12 is open"],
    ["closed", "Delete the branch skipped: PR #12 was closed without merging"],
  ] as const) {
    const ctx = await finishedWork("feature", deletesBranch());
    ctx.pulls.set(12, { state, headSha: "abc1234def5678", baseBranch: "main" });
    await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
    assert.deepEqual(ctx.deletions, [], state);
    assert.equal(summaries(ctx.store, ctx.task.id)[0], note);
    assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "done");
    assert.equal(ctx.store.getTask(ctx.task.id).pr?.state, state, "the refreshed PR state is recorded on the task");
  }
  const none = await finishedWork("feature", deletesBranch());
  none.worktree.pr = null;
  await none.workflow.move(none.gateway, none.task.id, "done", toDone);
  assert.deepEqual(none.deletions, []);
  assert.equal(summaries(none.store, none.task.id)[0], "Delete the branch skipped: the task has no PR");
});

test("a failing gh or git leaves a note and the list carries on", async () => {
  const gh = await finishedWork("feature", deletesBranch());
  gh.pulls.set(12, new Error("error connecting to api.github.com"));
  await gh.workflow.move(gh.gateway, gh.task.id, "done", toDone);
  assert.deepEqual(gh.deletions, []);
  assert.equal(summaries(gh.store, gh.task.id)[0], "Delete the branch skipped: couldn't check PR #12 (error connecting to api.github.com)");
  assert.equal(gh.store.getTask(gh.task.id).wrapup?.state, "done");

  const git = await finishedWork("feature", deletesBranch());
  git.deletion.set("local", new Error("fatal: not a git repository"));
  await git.workflow.move(git.gateway, git.task.id, "done", toDone);
  assert.deepEqual(summaries(git.store, git.task.id).slice(0, 2), ["Deleted the remote branch task/playlist-import", "Couldn't delete the local branch task/playlist-import: fatal: not a git repository"]);
  assert.equal(git.store.getTask(git.task.id).wrapup?.state, "done");
});

test("a moved head or a checked-out branch is kept, and a remote branch already gone counts as done", async () => {
  const ctx = await finishedWork("feature", deletesBranch());
  ctx.deletion.set("local", { result: "skipped", reason: "it has moved since the PR merged" });
  ctx.deletion.set("remote", { result: "gone" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.deepEqual(summaries(ctx.store, ctx.task.id).slice(0, 2), ["The remote branch task/playlist-import was already gone", "Kept the local branch task/playlist-import: it has moved since the PR merged"]);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "done");
});

test("a task whose branch was deleted reopens on a fresh worktree off its base", async () => {
  const { workflow, gateway, task, store, created, branches } = await finishedWork("feature", deletesBranch());
  await workflow.move(gateway, task.id, "done", toDone);
  branches.delete("task/playlist-import");
  await workflow.move(gateway, task.id, "build", toDone);
  assert.equal(created.at(-1)!.checkoutBranch, undefined);
  assert.equal(created.at(-1)!.base, "main");
  assert.match(summaries(store, task.id).join("\n"), /Branch task\/playlist-import is gone; started a fresh worktree off main/);
});

// --- Command actions ---

const changelog = (over: Partial<{ timeoutMinutes: number }> = {}) =>
  featureWith([{ kind: "command", name: "Changelog", command: "npm run changelog", timeoutMinutes: 5, ...over }, { kind: "archive-workspace" }]);

test("a command action runs in the task's worktree with the deploy's MULTITRACK_* variables, then the list carries on at exit 0", async () => {
  const ctx = await finishedWork("feature", changelog());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.equal(ctx.runner.starts.length, 1);
  const start = ctx.runner.starts[0]!;
  assert.equal(start.command, "npm run changelog");
  assert.equal(start.cwd, "/worktrees/task");
  assert.deepEqual(start.env, {
    MULTITRACK_TASK_ID: ctx.task.id,
    MULTITRACK_PR_NUMBER: "",
    MULTITRACK_PR_URL: "",
    MULTITRACK_BRANCH: "main",
    MULTITRACK_BASE: "main",
    MULTITRACK_WORKTREE: "/worktrees/task",
  });
  const running = ctx.store.getTask(ctx.task.id);
  assert.equal(running.ball.reason, "Wrapping up · Changelog (2/3)");
  assert.equal(running.wrapup?.run?.state, "running");
  assert.deepEqual(ctx.archived, [], "the archive waits for the command");
  assert.equal(summaries(ctx.store, ctx.task.id)[0], "Changelog started: npm run changelog");

  ctx.runner.finish(start.id, 0, "Wrote CHANGELOG.md\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.deepEqual(ctx.archived, ["wks_1"]);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "done");
  const finished = ctx.store.events(ctx.task.id).find((e) => e.summary === "Changelog finished (exit 0)");
  assert.equal(finished?.detail, "Wrote CHANGELOG.md\n");
  assert.deepEqual(ctx.runner.discarded, [start.id]);
});

test("a command that exits non-zero fails the list, its output's tail on the task; Retry runs it again, Skip carries on", async () => {
  const ctx = await finishedWork("feature", changelog());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  ctx.runner.finish(ctx.runner.last(), 3, "npm ERR! missing script\n");
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  const failed = ctx.store.getTask(ctx.task.id);
  assert.equal(failed.wrapup?.state, "failed");
  assert.equal(failed.wrapup?.detail, "exit 3");
  assert.equal(failed.wrapup?.run?.outputTail, "npm ERR! missing script");
  assert.equal(failed.ball.reason, "Changelog failed");
  assert.equal(summaries(ctx.store, ctx.task.id)[0], "Changelog failed (exit 3)");
  assert.deepEqual(ctx.archived, []);

  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  assert.equal(ctx.runner.starts.length, 2);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "running");
  ctx.runner.finish(ctx.runner.last(), 1);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  assert.deepEqual(ctx.archived, ["wks_1"]);
});

test("a command past its time limit is stopped and fails", async () => {
  const ctx = await finishedWork("feature", changelog());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  ctx.clock.now += 6 * 60_000;
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.deepEqual(ctx.runner.stopped, [ctx.runner.last()]);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.detail, "Timed out after 5 min: result unknown, it may be half done");
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "failed");
});

test("a command that can't start, or whose process is gone, fails", async () => {
  const cantStart = await finishedWork("feature", changelog());
  cantStart.runner.failStart.error = "spawn /bin/sh ENOENT";
  await cantStart.workflow.move(cantStart.gateway, cantStart.task.id, "done", toDone);
  assert.equal(cantStart.store.getTask(cantStart.task.id).wrapup?.state, "failed");
  assert.equal(cantStart.store.getTask(cantStart.task.id).wrapup?.detail, "couldn't start: spawn /bin/sh ENOENT");

  const gone = await finishedWork("feature", changelog());
  await gone.workflow.move(gone.gateway, gone.task.id, "done", toDone);
  gone.runner.gone(gone.runner.last());
  await gone.workflow.reconcileDeploys(gone.gateway);
  assert.equal(gone.store.getTask(gone.task.id).wrapup?.state, "failed");
  assert.match(gone.store.getTask(gone.task.id).wrapup!.detail!, /process is gone/);
});

test("a tracker started later records a command that finished while none was running, and the list carries on", async () => {
  const ctx = await finishedWork("feature", changelog());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  ctx.runner.finish(ctx.runner.last(), 0);
  const later = new Workflow(ctx.store, ctx.tracks, () => [], { runner: ctx.runner.runner, now: () => ctx.clock.now });
  await later.reconcileDeploys(null);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.run?.state, "succeeded", "recorded without Paseo");
  assert.deepEqual(ctx.archived, []);
  await later.hooks.reconcile(ctx.gateway);
  assert.deepEqual(ctx.archived, ["wks_1"]);
});

test("leaving Done or deleting the task kills its running command", async () => {
  const leave = await finishedWork("feature", changelog());
  await leave.workflow.move(leave.gateway, leave.task.id, "done", toDone);
  const id = leave.runner.last();
  await leave.workflow.move(leave.gateway, leave.task.id, "test", { ...toDone, runAutomation: false });
  assert.deepEqual(leave.runner.stopped, [id]);
  assert.equal(leave.store.runningDeploys().length, 0);
  assert.ok(summaries(leave.store, leave.task.id).includes("Changelog stopped: the task left Done"));
  assert.equal(leave.store.getTask(leave.task.id).stepId, "test", "the move is never refused");

  const del = await finishedWork("feature", changelog());
  await del.workflow.move(del.gateway, del.task.id, "done", toDone);
  await del.workflow.hooks.leaving(del.gateway, del.task.id);
  del.store.deleteTask(del.task.id);
  assert.deepEqual(del.runner.stopped, [del.runner.last()]);
});

test("a task leaving Done while its command is starting, or its archive is reading the worktree, stops it", async () => {
  const command = await finishedWork("feature", changelog());
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reading!: () => void;
  const read = new Promise<void>((resolve) => (reading = resolve));
  command.gateway.currentBranch = async () => {
    reading();
    await gate;
    return "task/playlist-import";
  };
  const toDoneMove = command.workflow.move(command.gateway, command.task.id, "done", toDone);
  await read;
  await command.workflow.move(command.gateway, command.task.id, "test", { stopRunning: true, runAutomation: false });
  release();
  await toDoneMove;
  assert.deepEqual(command.runner.stopped, [command.runner.last()]);
  assert.equal(command.store.runningDeploys().length, 0);

  const archive = await finishedWork();
  archive.worktree.uncommitted = 1;
  await archive.workflow.move(archive.gateway, archive.task.id, "done", toDone);
  archive.worktree.uncommitted = 0;
  let releaseGit!: () => void;
  const gitGate = new Promise<void>((resolve) => (releaseGit = resolve));
  let gitReading!: () => void;
  const gitRead = new Promise<void>((resolve) => (gitReading = resolve));
  const readWorktree = archive.gateway.readWorktree.bind(archive.gateway);
  archive.gateway.readWorktree = async (...args) => {
    gitReading();
    await gitGate;
    return readWorktree(...args);
  };
  const recheck = archive.workflow.hooks.recheck(archive.gateway, archive.task.id);
  await gitRead;
  await archive.workflow.move(archive.gateway, archive.task.id, "test", { stopRunning: true, runAutomation: false });
  releaseGit();
  await recheck;
  assert.deepEqual(archive.archived, []);
  assert.equal(archive.store.getTask(archive.task.id).workspaceId, "wks_1");
});

test("a command action doesn't take the project's deploy slot", async () => {
  const ctx = await finishedWork("feature", changelog());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.equal(ctx.store.projectSlotHolder("/repo"), null);
  assert.equal(ctx.store.getTask(ctx.task.id).deploy, null);
});

test("a command action is skipped with a note when the task has no workspace", async () => {
  const { workflow, gateway, task, store, runner } = setup("feature", changelog());
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(runner.starts, []);
  assert.ok(summaries(store, task.id).includes("Changelog skipped: the task has no workspace"));
  assert.equal(store.getTask(task.id).wrapup?.state, "done");
});

test("on a main-checkout track a command runs in the project checkout", async () => {
  const research = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "research")!;
  const tracks = trackSource([{ ...research, done: [{ kind: "command", command: "make notes", timeoutMinutes: 5 }, { kind: "archive-sessions" }] }]);
  const { workflow, gateway, task, runner } = setup("research", tracks);
  await startSession(workflow, gateway, task.id);
  await workflow.move(gateway, task.id, "done", { stopRunning: false, runAutomation: true });
  assert.equal(runner.starts[0]!.cwd, "/repo");
  assert.equal(runner.starts[0]!.env.MULTITRACK_WORKTREE, "");
});

// --- Agent actions ---

const retro = (prompt = "Write a retro for {task.key}. The plan was:\n\n{outcome.plan}") =>
  featureWith([{ kind: "agent", name: "Retro", prompt }, { kind: "archive-workspace" }]);

/** A Feature task whose Plan reported done, now in Build with its session finished: the next move decides Done. */
async function plannedWork(tracks: TrackSource<PromptedTrack>) {
  const ctx = setup("feature", tracks);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "plan", toDone);
  const plan = ctx.created.at(-1)!.agentId;
  ctx.workflow.reportOutcome(plan, { kind: "done", message: "Use the cursor API" });
  await ctx.workflow.onTurnEnded(ctx.gateway, plan, "p1", completed, null);
  await ctx.workflow.approve(ctx.gateway, ctx.task.id);
  const build = ctx.created.at(-1)!.agentId;
  await ctx.workflow.onTurnEnded(ctx.gateway, build, "b1", completed, null);
  return { ...ctx, build };
}

/** The Done agent's session, as the fake created it. */
const doneAgent = (ctx: { created: CreatedAgent[] }) => ctx.created.find((c) => c.stepId === "done")!;

test("an agent action starts a fresh session in the task's workspace with its rendered prompt and the session defaults", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const started = doneAgent(ctx);
  assert.equal(started.workspaceId, "wks_1", "the task's workspace, not a new one");
  assert.equal(started.agent.pick, undefined, "never a pick: the session defaults apply");
  assert.equal(started.title, `${ctx.task.key} · Playlist import · Done · Retro`);
  assert.match(started.prompt, new RegExp(`^Write a retro for ${ctx.task.key}\\. The plan was:\\n\\nUse the cursor API`));
  assert.match(started.prompt, /report_outcome/, "with the outcome instructions");
  assert.deepEqual(ctx.sent, [], "never a continued session");
  assert.equal(ctx.created.filter((c) => c.stepId === "done").length, 1, "Done's hooks run in order here, not all at once as other steps' hooks do");
  const task = ctx.store.getTask(ctx.task.id);
  assert.equal(task.wrapup?.state, "running");
  assert.equal(task.wrapup?.agentId, started.agentId);
  assert.equal(task.ball.reason, "Wrapping up · Retro (2/3)");
  assert.deepEqual(ctx.archived, []);
  assert.deepEqual([ctx.store.agent(started.agentId)!.role, ctx.store.agent(started.agentId)!.hook], ["hook", "Retro"]);
});

test("an agent action's own agent settings reach the gateway; without them it follows the session defaults", async () => {
  const ctx = await plannedWork(featureWith([{ kind: "agent", name: "Retro", prompt: "Write a retro", agentSettings: { provider: "claude", model: "haiku" } }]));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.deepEqual(doneAgent(ctx).agent, { own: { provider: "claude", model: "haiku" } });
});

test("a Done agent action's levels are its own settings, then the task-wide ones", async () => {
  const ctx = await plannedWork(featureWith([{ kind: "agent", name: "Retro", prompt: "Write a retro", agentSettings: { provider: "claude", model: "haiku" } }]));
  ctx.store.setTaskModels(ctx.task.id, null, { provider: "claude", model: "opus" });
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.deepEqual(doneAgent(ctx).stack, [
    { from: "own", settings: { provider: "claude", model: "haiku" } },
    { from: "task", settings: { provider: "claude", model: "opus" } },
  ]);
});

test("done from the agent carries the list on to the archive, and its outcome stays out of the step outcomes", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Retro written" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, null);
  assert.deepEqual(ctx.archived, ["wks_1"]);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "done");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "done", "an action agent never routes the task");
  assert.deepEqual(Object.keys(ctx.store.doneOutcomes(ctx.task.id)), ["plan"]);
  assert.notEqual(ctx.store.previousOutcome(ctx.task.id), "Retro written");
  assert.equal(ctx.store.latestOutcome(ctx.task.id)?.stepId, "plan");
});

test("a question puts the task under Needs you; a later done from the same session carries on", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  ctx.workflow.reportOutcome(agentId, { kind: "question", message: "Which release does this go in?" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, null);
  const waiting = ctx.store.getTask(ctx.task.id);
  assert.equal(waiting.wrapup?.state, "needs_you");
  assert.deepEqual([waiting.ball.state, waiting.ball.reason, waiting.ball.message], ["needs_me", "Retro: Agent asked a question", "Which release does this go in?"]);
  assert.equal(waiting.currentAgentId, agentId, "Open session opens the agent");
  assert.deepEqual(ctx.archived, []);

  ctx.workflow.onTurnStarted(agentId, "r2");
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "In 2.4" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r2", completed, null);
  assert.deepEqual(ctx.archived, ["wks_1"]);
});

test("Skip carries on without the agent; a turn that ends without a report needs you too", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, "I wrote half of it.");
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "needs_you");
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  assert.deepEqual(ctx.archived, ["wks_1"]);
});

/** An agent action in needs_you whose session has since gone back to `state`. */
async function needsYouAgain(state: "permission" | "working", kind: "permission" | "plan" = "permission") {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, "I wrote half of it.");
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "needs_you");
  const request = { requestId: "req_1", tool: "Bash", summary: "npm test", actions: [] };
  ctx.store.setAgentState(agentId, state, state === "permission" ? { wait: { kind, message: null, questions: [], request } } : {});
  return { ...ctx, agentId };
}

for (const [what, state, kind] of [["a permission request", "permission", "permission"], ["a plan approval", "permission", "plan"], ["its turn", "working", "permission"]] as const) {
  test(`Skip stops an agent action waiting on ${what}, and the cleanup after it isn't held by it`, async () => {
    const ctx = await needsYouAgain(state, kind);
    await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
    assert.deepEqual(ctx.stopped, [ctx.agentId]);
    assert.deepEqual(ctx.archived, ["wks_1"]);
    assert.ok(summaries(ctx.store, ctx.task.id).includes("Stopped the Retro agent"));
    assert.ok(summaries(ctx.store, ctx.task.id).includes("Skipped: Retro"));
  });
}

test("Skip leaves an agent that has already finished alone", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, "I wrote half of it.");
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  assert.deepEqual(ctx.stopped, []);
});

test("if Skip can't stop the agent the list still moves on, the timeline says so, and the running session holds the archive", async () => {
  const ctx = await needsYouAgain("permission");
  ctx.gateway.stop = async () => {
    throw new Error("paseo stop failed");
  };
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  assert.ok(summaries(ctx.store, ctx.task.id).includes("Couldn't stop the Retro agent: its session may still be waiting"));
  assert.ok(summaries(ctx.store, ctx.task.id).includes("Skipped: Retro"));
  const held = ctx.store.currentWrapup(ctx.task.id);
  assert.deepEqual([held?.position, held?.state], [1, "held"]);
  assert.deepEqual(ctx.archived, []);
  assert.equal(ctx.store.agent(ctx.agentId)?.state, "permission");
});

test("the canceled turn that arrives after Skip leaves the next action alone", async () => {
  const ctx = await plannedWork(featureWith([{ kind: "agent", name: "Retro", prompt: "Write it" }, { kind: "agent", name: "Notes", prompt: "Write them" }]));
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const first = doneAgent(ctx).agentId;
  await ctx.workflow.onTurnEnded(ctx.gateway, first, "r1", completed, "Half.");
  ctx.store.setAgentState(first, "permission", { wait: { kind: "permission", message: null, questions: [], request: { requestId: "req_1", tool: "Bash", summary: "ls", actions: [] } } });
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  const running = ctx.store.currentWrapup(ctx.task.id);
  assert.deepEqual([running?.position, running?.state], [1, "running"]);
  assert.equal(ctx.store.agent(first)?.state, "canceled");
  await ctx.workflow.onTurnEnded(ctx.gateway, first, "r2", { kind: "canceled" }, null);
  const after = ctx.store.currentWrapup(ctx.task.id);
  assert.deepEqual([after?.position, after?.state], [1, "running"]);
});

test("a task that leaves Done while Skip stops the agent gets nothing written by its old list", async () => {
  const ctx = await needsYouAgain("permission");
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let stopping!: () => void;
  const stopStarted = new Promise<void>((r) => (stopping = r));
  ctx.gateway.stop = async () => (stopping(), await gate);
  const skip = ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  await stopStarted;
  ctx.gateway.stop = async () => undefined;
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "build", { stopRunning: false, runAutomation: false });
  release();
  await skip;
  assert.ok(!summaries(ctx.store, ctx.task.id).includes("Skipped: Retro"));
  assert.deepEqual(ctx.archived, []);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup, null);
});

test("a failed or stopped agent turn fails the action; Retry starts a fresh session", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const first = doneAgent(ctx).agentId;
  await ctx.workflow.onTurnEnded(ctx.gateway, first, "r1", { kind: "failed", error: { message: "rate limited" } }, null);
  const failed = ctx.store.getTask(ctx.task.id);
  assert.equal(failed.wrapup?.state, "failed");
  assert.equal(failed.wrapup?.detail, "the agent failed: rate limited");
  assert.equal(failed.ball.reason, "Retro failed");
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "retry");
  const again = ctx.created.filter((c) => c.stepId === "done");
  assert.equal(again.length, 2);
  assert.notEqual(again[1]!.agentId, first);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.agentId, again[1]!.agentId);
});

test("leaving Done stops the running agent and drops the rest of the list", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: false, runAutomation: true });
  assert.ok(ctx.stopped.includes(agentId));
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "late" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, null);
  assert.deepEqual(ctx.archived, [], "a list the task left never carries on");
  assert.equal(ctx.store.getTask(ctx.task.id).stepId, "test");
});

test("an agent action is skipped with a note when the task has no workspace: Done never creates one", async () => {
  const { workflow, gateway, task, store, created } = setup("feature", retro());
  await workflow.move(gateway, task.id, "done", toDone);
  assert.deepEqual(created, []);
  assert.ok(summaries(store, task.id).includes("Retro skipped: the task has no workspace"));
  assert.equal(store.getTask(task.id).wrapup?.state, "done");
});

test("an outcome reported while the tracker was down is applied once the agent is idle; a lost session stops the list", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  // The turn ended while no tracker was listening: the reconciler saw the agent idle, with its report.
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Retro written" });
  ctx.store.setAgentState(agentId, "finished");
  await ctx.workflow.hooks.reconcile(ctx.gateway);
  assert.deepEqual(ctx.archived, ["wks_1"]);

  const lost = await plannedWork(retro());
  await lost.workflow.move(lost.gateway, lost.task.id, "done", toDone);
  lost.store.setAgentState(doneAgent(lost).agentId, "archived");
  await lost.workflow.hooks.reconcile(lost.gateway);
  const stopped = lost.store.getTask(lost.task.id);
  assert.equal(stopped.wrapup?.state, "stopped");
  assert.equal(stopped.wrapup?.detail, "The Retro session is gone");
  await lost.workflow.hooks.act(lost.gateway, lost.task.id, "resume");
  assert.equal(lost.created.filter((c) => c.stepId === "done").length, 2, "Run remaining actions starts it again");
});

test("an agent that can't start fails the action", async () => {
  const ctx = await plannedWork(retro());
  ctx.gateway.createAgent = async () => {
    throw new Error("provider unavailable");
  };
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.state, "failed");
  assert.equal(ctx.store.getTask(ctx.task.id).wrapup?.detail, "couldn't start the agent: provider unavailable");
});

test("the preview of a Done agent action is exactly the prompt it would send", async () => {
  const tracks = retro();
  const ctx = await plannedWork(tracks);
  const preview = await ctx.workflow.previewPrompt(ctx.gateway, ctx.task.id, tracks.find("feature")!, { doneAction: 0 });
  assert.equal(ctx.created.filter((c) => c.stepId === "done").length, 0, "a preview starts nothing");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.equal(doneAgent(ctx).prompt, preview);
  await assert.rejects(ctx.workflow.previewPrompt(ctx.gateway, ctx.task.id, tracks.find("feature")!, { doneAction: 1 }), /Archive the workspace isn't an agent, so it sends no prompt/);
});

test("leaving Done while an agent you answered is working again stops it", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  ctx.workflow.reportOutcome(agentId, { kind: "question", message: "Which release?" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, null);
  ctx.workflow.onTurnStarted(agentId, "r2");
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "test", { stopRunning: false, runAutomation: true });
  assert.ok(ctx.stopped.includes(agentId));
});

test("an agent action a restart cut short while its session was starting stops the list", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  // As if the tracker stopped before the new session was recorded on the list.
  const wrapup = ctx.store.currentWrapup(ctx.task.id)!;
  ctx.store.updateWrapup(wrapup.id, { state: "running", detail: null, agentId: null });

  const restarted = new Workflow(ctx.store, ctx.tracks, () => [], { runner: ctx.runner.runner, now: () => ctx.clock.now });
  await restarted.hooks.reconcile(ctx.gateway);
  const stopped = ctx.store.getTask(ctx.task.id);
  assert.equal(stopped.wrapup?.state, "stopped");
  assert.equal(stopped.wrapup?.detail, "The Retro session never started");
  await restarted.hooks.act(ctx.gateway, ctx.task.id, "resume");
  assert.equal(ctx.created.filter((c) => c.stepId === "done").length, 2, "Run remaining actions starts it again");
});

test("a command action a restart cut short before its run was recorded stops the list", async () => {
  const ctx = await finishedWork("feature", changelog());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  // As if the tracker stopped while the workspace was created, before the run was recorded on the list.
  const wrapup = ctx.store.currentWrapup(ctx.task.id)!;
  ctx.store.updateWrapup(wrapup.id, { state: "running", detail: null, runId: null });

  const restarted = new Workflow(ctx.store, ctx.tracks, () => [], { runner: ctx.runner.runner, now: () => ctx.clock.now });
  await restarted.hooks.reconcile(ctx.gateway);
  const stopped = ctx.store.getTask(ctx.task.id);
  assert.deepEqual([stopped.wrapup?.state, stopped.wrapup?.detail], ["stopped", "The Changelog command never started"]);
  await restarted.hooks.act(ctx.gateway, ctx.task.id, "resume");
  assert.equal(ctx.runner.starts.length, 2, "Run remaining actions starts it again");
});

test("a command whose branch can't be read fails rather than staying running with no process", async () => {
  const ctx = await finishedWork("feature", changelog());
  ctx.gateway.currentBranch = async () => {
    throw new Error("git exploded");
  };
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.deepEqual(ctx.runner.starts, []);
  const wrapup = ctx.store.getTask(ctx.task.id).wrapup;
  assert.equal(wrapup?.state, "failed");
  assert.equal(wrapup?.detail, "couldn't start: git exploded");
});

test("Clean up now is refused while an agent or command action is running or waiting on you", async () => {
  const agent = await plannedWork(retro());
  await agent.workflow.move(agent.gateway, agent.task.id, "done", toDone);
  const { agentId } = doneAgent(agent);
  await assert.rejects(agent.workflow.hooks.cleanUpNow(agent.gateway, agent.task.id), /still running/);
  agent.workflow.reportOutcome(agentId, { kind: "question", message: "Which release?" });
  await agent.workflow.onTurnEnded(agent.gateway, agentId, "r1", completed, null);
  await assert.rejects(agent.workflow.hooks.cleanUpNow(agent.gateway, agent.task.id), /still running/);
  assert.equal(agent.store.getTask(agent.task.id).wrapup?.agentId, agentId, "the list still follows its session");
  assert.ok(!agent.stopped.includes(agentId));
  assert.deepEqual(agent.archived, []);

  const command = await finishedWork("feature", changelog());
  await command.workflow.move(command.gateway, command.task.id, "done", toDone);
  await assert.rejects(command.workflow.hooks.cleanUpNow(command.gateway, command.task.id), /still running/);
  assert.equal(command.store.currentWrapup(command.task.id)?.runId, command.runner.last());
  assert.deepEqual(command.runner.stopped, []);
});

test("an agent action waiting on you whose session was archived stops the list", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  ctx.workflow.reportOutcome(agentId, { kind: "question", message: "Which release?" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, null);
  ctx.store.setAgentState(agentId, "archived");
  await ctx.workflow.hooks.reconcile(ctx.gateway);
  const stopped = ctx.store.getTask(ctx.task.id);
  assert.equal(stopped.wrapup?.state, "stopped");
  assert.equal(stopped.wrapup?.detail, "The Retro session is gone");
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "resume");
  assert.equal(ctx.created.filter((c) => c.stepId === "done").length, 2, "Run remaining actions starts it again");
});

// Each action's result is recorded on the wrap-up (decision 60), so the task's hook list can show it.

test("a full run records done for each action, with the agent action's session", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Retro written" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, null);
  assert.deepEqual(ctx.store.currentWrapup(ctx.task.id)?.results, [
    { result: "done", agentId, runId: null },
    { result: "done", agentId: null, runId: null },
  ]);
});

test("Skip records skipped", async () => {
  const ctx = await finishedWork("feature", changelog());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  ctx.runner.finish(ctx.runner.last(), 3);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  await ctx.workflow.hooks.act(ctx.gateway, ctx.task.id, "skip");
  assert.deepEqual(ctx.store.currentWrapup(ctx.task.id)?.results.map((r) => r.result), ["skipped", "done"]);
});

test("an agent or command action on a task without a workspace records skipped, with its note", async () => {
  for (const [tracks, note] of [[retro(), "Retro skipped: the task has no workspace"], [changelog(), "Changelog skipped: the task has no workspace"]] as const) {
    const { workflow, gateway, task, store } = setup("feature", tracks);
    await workflow.move(gateway, task.id, "done", toDone);
    assert.equal(store.currentWrapup(task.id)?.results[0]?.result, "skipped", note);
    assert.ok(summaries(store, task.id).includes(note));
  }
});

test("a Done task's hook list follows its frozen actions, and an archived agent's session can't be opened", async () => {
  const ctx = await plannedWork(retro());
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  const { agentId } = doneAgent(ctx);
  const rows = () => ctx.store.taskHooks(ctx.task.id).map((r) => [r.name, r.kind, r.state, r.agentId, r.current]);
  assert.deepEqual(rows(), [
    ["Snapshot", "builtin", "done", null, false],
    ["Retro", "agent", "running", agentId, true],
    ["Archive the workspace", "builtin", "waiting", null, false],
  ]);
  ctx.workflow.reportOutcome(agentId, { kind: "done", message: "Retro written" });
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "r1", completed, null);
  assert.deepEqual(rows(), [
    ["Snapshot", "builtin", "done", null, false],
    ["Retro", "agent", "done", null, false],
    ["Archive the workspace", "builtin", "done", null, false],
  ], "the archive took the Retro session with the workspace");
});

test("an archived task's held cleanup waits: no recheck, reconcile, Clean up anyway or Clean up now until it's unarchived", async () => {
  const { workflow, gateway, task, store, archived, worktree } = await finishedWork();
  worktree.uncommitted = 1;
  await workflow.move(gateway, task.id, "done", toDone);
  store.archiveTask(task.id, "you");
  worktree.uncommitted = 0;
  await workflow.hooks.recheck(gateway, task.id);
  await workflow.hooks.reconcile(gateway);
  const refused = { message: `${task.key} is archived. Unarchive it first.` };
  await assert.rejects(workflow.hooks.act(gateway, task.id, "force"), refused);
  await assert.rejects(workflow.hooks.cleanUpNow(gateway, task.id), refused);
  assert.deepEqual(archived, []);
  assert.equal(store.getTask(task.id).wrapup?.state, "held");
  store.unarchiveTask(task.id);
  await workflow.hooks.reconcile(gateway);
  assert.deepEqual(archived, ["wks_1"]);
});

test("a Done script's {commands.x} runs the project's command line; an optional Done hook whose command is missing is skipped with a note", async () => {
  const tracks = featureWith([
    { kind: "command", name: "Changelog", command: "{commands.changelog} --since main", timeoutMinutes: 15 },
    { kind: "agent", name: "Retro", prompt: "Read {commands.retro}", optional: true },
    { kind: "archive-workspace" },
  ]);
  const ctx = setup("feature", tracks, new DatabaseSync(":memory:"), { changelog: { command: "npm run changelog" } });
  const { agentId } = await startSession(ctx.workflow, ctx.gateway, ctx.task.id);
  await ctx.workflow.onTurnEnded(ctx.gateway, agentId, "t1", completed, null);
  await ctx.workflow.move(ctx.gateway, ctx.task.id, "done", toDone);
  assert.equal(ctx.runner.starts[0]?.command, "npm run changelog --since main");
  ctx.runner.finish(ctx.runner.last(), 0);
  await ctx.workflow.reconcileDeploys(ctx.gateway);
  assert.ok(summaries(ctx.store, ctx.task.id).includes("Retro skipped: this project defines no retro command; add one to .paseo/multitrack.yaml"));
  assert.deepEqual(ctx.archived, ["wks_1"]);
});

test("a hook agent's footer: the next hook, then the step's own work, or on a step you finish yourself the developer", () => {
  const actions: DoneAction[] = [
    { kind: "command", name: "Lint", command: "npm run lint", timeoutMinutes: 10 },
    { kind: "agent", name: "Look", prompt: "Look." },
  ];
  const build = { id: "build", name: "Build", agent: true };
  const deploy = { id: "deploy", name: "Deploy", agent: false };
  assert.equal(hookNext(build, actions, 0), "Build go on to its next hook");
  assert.equal(hookNext(build, actions, 1), "Build's own work start");
  assert.equal(hookNext(deploy, actions, 1), "Deploy wait for the developer");
  assert.equal(hookNext({ id: "run-tests", name: "Run tests", agent: false, script: { command: "npm test" } }, actions, 1), "Run tests run its command", "a script step's command runs next");
});
