import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needsYouNow, waitsOnYou, type BallState } from "../shared/ball.ts";
import { createReconciler } from "../server/lifecycle.ts";
import { ArchiveRefusedError, DefinitionConflictError, Store, TaskNotFoundError } from "../server/store.ts";
import { TrackRegistry } from "../server/tracks-registry.ts";
import { builtinTracks } from "./fixtures/templates.ts";

function setup() {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 9, 7, 0, 0, tick++)).toISOString();
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks, now);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  return { store, task };
}

test("a new task starts in its track's first step, in the backlog", () => {
  const { task } = setup();
  assert.equal(task.stepId, "backlog");
  assert.equal(task.ball.state, "backlog");
  assert.equal(task.workspaceId, null);
});

test("unknown tracks and steps are rejected", () => {
  const { store, task } = setup();
  assert.throws(() => store.createTask({ title: "x", description: "", trackId: "nope", projectPath: "/r", projectName: "r" }));
  assert.throws(() => store.moveTask(task.id, "nope"));
  assert.throws(() => store.getTask("tsk_missing"), TaskNotFoundError);
});

test("a note can link to the session it's about", () => {
  const { store, task } = setup();
  store.note(task.id, "human", "Started by “Debug imports” at your request", null, { kind: "agent", id: "s1" });
  assert.deepEqual(store.events(task.id)[0]!.link, { kind: "agent", id: "s1", openable: true });
});

test("moving records an event and changes the ball", () => {
  const { store, task } = setup();
  const moved = store.moveTask(task.id, "build");
  assert.equal(moved.ball.state, "idle");
  assert.match(store.events(task.id)[0]!.summary, /Backlog → Build/);
});

test("agent lifecycle drives the ball and the current agent", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.bindWorkspace(task.id, "wks_1", null);
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  assert.equal(store.getTask(task.id).ball.state, "working");
  assert.equal(store.getTask(task.id).currentAgentId, "a1");

  store.recordPullRequest(task.id, { number: 7, url: "https://github.com/o/r/pull/7", state: "open" });
  assert.ok(store.liveSessions().every((s) => s.hasPr), "once the task has a PR, its sessions say so");

  store.setAgentState("a1", "finished", { summary: "Turn finished", lastMessage: "Merge or overwrite?", dedupeKey: "a1:t1" });
  const ball = store.getTask(task.id).ball;
  assert.equal(ball.state, "needs_me");
  assert.equal(ball.message, "Merge or overwrite?");
});

test("an agent waiting on an interactive question shows the question, until it stops waiting", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });

  store.setAgentState("a1", "permission", { summary: "Agent asked a question", dedupeKey: "a1:perm:r1", wait: { kind: "question", message: "Merge or overwrite?", questions: [] } });
  const since = store.agent("a1")!.stateAt;
  assert.deepEqual(store.getTask(task.id).ball, { state: "needs_me", reason: "Agent asked a question", since, message: "Merge or overwrite?", questions: [], replyTo: null });

  store.setAgentState("a1", "working");
  assert.equal(store.agent("a1")!.wait, null);
  store.setAgentState("a1", "permission", { summary: "Agent asked for permission", dedupeKey: "a1:perm:r2", wait: { kind: "permission", message: null, questions: [] } });
  assert.deepEqual(store.getTask(task.id).ball.message, null);
  assert.equal(store.getTask(task.id).ball.reason, "Agent needs permission");
  store.setAgentState("a1", "finished");
  assert.equal(store.agent("a1")!.wait, null);
});

test("an agent's start time stays put while its state changes", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  const started = store.agent("a1")!.startedAt;
  assert.equal(started, store.agent("a1")!.stateAt);

  store.setAgentState("a1", "finished", { summary: "Turn finished", dedupeKey: "a1:t1" });
  const after = store.agent("a1")!;
  assert.equal(after.startedAt, started);
  assert.notEqual(after.stateAt, started);
});

test("a waiting agent's questions are kept, and a re-read that only changes them still records them", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  const ask = (text: string) => ({ kind: "question" as const, message: null, questions: [{ text, recommended: null, options: [{ label: "Yes", description: "Do it" }] }] });
  store.setAgentState("a1", "permission", { summary: "Agent asked a question", dedupeKey: "a1:perm:r1", wait: ask("Which DB?") });
  assert.deepEqual(store.getTask(task.id).ball.questions, ask("Which DB?").questions);
  assert.equal(store.setAgentState("a1", "permission", { wait: ask("Which DB?") }), false);
  assert.equal(store.setAgentState("a1", "permission", { wait: ask("Which table?") }), true);
  assert.deepEqual(store.agent("a1")!.wait, ask("Which table?"));
  store.setAgentState("a1", "working", { summary: "Question answered" });
  assert.deepEqual(store.getTask(task.id).ball.questions, [], "answering clears them");
});

test("a task from before PR sizes has none until its next lookup", () => {
  const { store, task } = setup();
  store.recordPullRequest(task.id, { number: 42, url: "https://github.com/o/r/pull/42", state: "draft" });
  assert.equal(store.getTask(task.id).prSize, null);
});

test("PR events link to the PR, and stay openable", () => {
  const { store, task } = setup();
  store.recordPullRequest(task.id, { number: 42, url: "https://github.com/o/r/pull/42", state: "draft" });
  store.recordPullRequest(task.id, { number: 42, url: "https://github.com/o/r/pull/42", state: "draft" });
  const events = store.events(task.id).filter((e) => e.kind === "pr");
  assert.equal(events.length, 1);
  assert.deepEqual(events[0]!.link, { kind: "url", id: "https://github.com/o/r/pull/42", openable: true });
});

test("startup leaves a card in a step its track no longer has where it is", () => {
  const db = new DatabaseSync(":memory:");
  const first = new Store(db, builtinTracks);
  const task = first.createTask({ title: "x", description: "", trackId: "feature", projectPath: "/r", projectName: "r" });
  db.prepare("update tasks set column_id = 'fix' where id = ?").run(task.id);
  assert.equal(new Store(db, builtinTracks).getTask(task.id).stepId, "fix");
});

test("replayed lifecycle events are no-ops", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: null, state: "working" });
  assert.equal(store.setAgentState("a1", "finished", { summary: "Turn finished", dedupeKey: "a1:t1" }), true);
  store.setAgentState("a1", "working", { summary: "Turn started", dedupeKey: "a1:t2:start" });
  assert.equal(store.setAgentState("a1", "finished", { summary: "Turn finished", dedupeKey: "a1:t1" }), false);
  assert.equal(store.getTask(task.id).ball.state, "working");
});

test("state changes for untracked agents are ignored", () => {
  const { store } = setup();
  assert.equal(store.setAgentState("stranger", "working"), false);
});

test("a step registration upgrades an ad-hoc one", () => {
  const { store, task } = setup();
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: null, role: "adhoc", title: null, state: "working" });
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "plan", role: "step", title: "Plan", state: "working" });
  const [agent] = store.agentsForTask(task.id);
  assert.equal(agent!.role, "step");
  assert.equal(agent!.stepId, "plan");
});

test("a step agent reads back as role step, though the database still stores it as 'column'", () => {
  const db = new DatabaseSync(":memory:");
  const store = new Store(db, builtinTracks);
  const task = store.createTask({ title: "x", description: "", trackId: "feature", projectPath: "/r", projectName: "r" });
  store.attachAgent({ taskId: task.id, agentId: "fresh", stepId: "build", role: "step", title: null, state: "working" });
  store.attachAgent({ taskId: task.id, agentId: "upgraded", stepId: null, role: "adhoc", title: null, state: "working" });
  store.attachAgent({ taskId: task.id, agentId: "upgraded", stepId: "plan", role: "step", title: null, state: "working" });
  const stored = db.prepare("select agent_id, role from task_agents order by agent_id").all().map((r) => [r.agent_id, r.role]);
  assert.deepEqual(stored, [["fresh", "column"], ["upgraded", "column"]]);
  assert.deepEqual(store.agentsForTask(task.id).map((a) => a.role), ["step", "step"]);
});

test("a task binds to exactly one workspace", () => {
  const { store, task } = setup();
  store.bindWorkspace(task.id, "wks_1", null);
  store.bindWorkspace(task.id, "wks_1", null);
  assert.throws(() => store.bindWorkspace(task.id, "wks_2", null));
  assert.equal(store.taskIdForWorkspace("wks_1"), task.id);
});

test("deleting a task removes its agents and events", () => {
  const { store, task } = setup();
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: null, role: "adhoc", title: null, state: "working" });
  store.deleteTask(task.id);
  assert.equal(store.isTracked("a1"), false);
  assert.deepEqual(store.listTasks(), []);
});

test("outcome history survives a continued session", () => {
  const { store, task } = setup();
  store.bindWorkspace(task.id, "wks_1", "/worktrees/task", "main");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  store.setOutcome("a1", { kind: "done", message: "Implemented" });
  store.continueAgent("a1", "fix", "Build session continues as Fix");
  store.setOutcome("a1", { kind: "done", message: "Fixed pager" });
  assert.deepEqual(store.doneOutcomes(task.id), { build: "Implemented", fix: "Fixed pager" });
  assert.equal(store.baseBranch(task.id), "main");
});

test("each card edit is stored as a version written by its author", () => {
  const { store, task } = setup();
  store.updateTask(task.id, { description: "Merge playlists by name" }, "Define agent");
  assert.deepEqual(
    store.versions(task.id).map((v) => [v.author, v.kind, v.description]),
    [
      ["Define agent", "edit", "Merge playlists by name"],
      ["you", "created", ""],
    ],
  );
  const after = store.getTask(task.id);
  assert.equal(after.versionId, store.versions(task.id)[0]!.id);
  assert.equal(after.definitionAuthor, "Define agent");
  assert.match(store.events(task.id)[0]!.summary, /Definition updated by Define agent/);
});

test("an edit started from an older version is a conflict unless forced", () => {
  const { store, task } = setup();
  const base = task.versionId;
  store.updateTask(task.id, { description: "Agent's take" }, "Define agent");
  assert.throws(
    () => store.updateTask(task.id, { description: "Mine" }, "you", { baseVersionId: base }),
    (err: unknown) => err instanceof DefinitionConflictError && err.current.author === "Define agent" && err.current.description === "Agent's take",
  );
  const kept = store.updateTask(task.id, { description: "Mine" }, "you", { baseVersionId: base, force: true });
  assert.equal(kept.description, "Mine");
  assert.deepEqual(
    store.versions(task.id).map((v) => [v.kind, v.description]),
    [
      ["kept_mine", "Mine"],
      ["edit", "Agent's take"],
      ["created", ""],
    ],
    "theirs stays in history",
  );
  // From the current version, no conflict.
  assert.equal(store.updateTask(task.id, { description: "Mine, again" }, "you", { baseVersionId: kept.versionId }).description, "Mine, again");
});

test("restoring a version saves it as a new version and records it on the timeline", () => {
  const { store, task } = setup();
  store.updateTask(task.id, { title: "Playlist import v2", description: "First" }, "Define agent");
  const first = store.versions(task.id)[0]!;
  store.updateTask(task.id, { description: "Second" });
  const restored = store.restoreVersion(task.id, first.id);
  assert.equal(restored.description, "First");
  assert.equal(restored.title, "Playlist import v2");
  assert.equal(store.versions(task.id)[0]!.kind, "restore");
  assert.match(store.events(task.id)[0]!.summary, /^Restored version 2 \(Define agent, /);
  assert.throws(() => store.restoreVersion(task.id, 9999));
});

test("renaming an attachment points the definition's references at the new name", () => {
  const { store, task } = setup();
  store.updateTask(task.id, { description: "See ![shot](attachment:shot.png) and `attachment:shot.png`" });
  store.addAttachment(task.id, { name: "shot.png", size: 3, mime: "image/png" });
  store.renameAttachment(task.id, "shot.png", "screen (1).png");
  assert.equal(store.getTask(task.id).description, "See ![shot](attachment:screen%20%281%29.png) and `attachment:shot.png`");
  assert.equal(store.versions(task.id)[0]!.kind, "attachment_rename");
  assert.deepEqual(store.attachments(task.id).map((a) => a.name), ["screen (1).png"]);
  assert.equal(store.getTask(task.id).attachmentCount, 1);
  store.removeAttachment(task.id, "screen (1).png");
  assert.deepEqual(
    store.events(task.id).slice(0, 3).map((e) => e.summary),
    ["Removed attachment screen (1).png", "Renamed attachment shot.png → screen (1).png", "Attached shot.png"],
  );
});

test("a task filed from another task links both ways", () => {
  const { store, task } = setup();
  const spun = store.createTask({
    title: "Rate-limit retries", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo",
    origin: { via: "agent", agentId: "a1", taskId: task.id, title: task.title },
  });
  assert.deepEqual(spun.origin, { agentId: "a1", taskId: task.id, taskKey: "FEAT-1", title: "Playlist import" });
  assert.equal(store.versions(spun.id)[0]!.author, "agent");
  const [created] = store.events(spun.id);
  assert.equal(created!.summary, "Created from FEAT-1");
  assert.deepEqual(created!.link, { kind: "task", id: task.id, openable: true });
  const [spunOff] = store.events(task.id);
  assert.equal(spunOff!.summary, "Spun off: “Rate-limit retries”");
  assert.deepEqual(spunOff!.link, { kind: "task", id: spun.id, openable: true });

  store.deleteTask(spun.id);
  assert.equal(store.events(task.id)[0]!.link!.openable, false, "deleted tasks don't open");
  assert.equal(store.getTask(task.id).stepId, "backlog", "the origin task is unaffected");
});

test("a follow-up you create from a task is yours, with a task origin and no agent", () => {
  const { store, task } = setup();
  const follow = store.createTask({
    title: "Rate-limit retries", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo",
    origin: { via: "you", agentId: null, taskId: task.id, title: task.title },
  });
  assert.deepEqual(follow.origin, { agentId: null, taskId: task.id, taskKey: "FEAT-1", title: "Playlist import" });
  assert.equal(store.versions(follow.id)[0]!.author, "you");
  assert.equal(store.events(follow.id)[0]!.summary, "Created from FEAT-1");
  const [onOrigin] = store.events(task.id);
  assert.equal(onOrigin!.summary, "Follow-up: QUICK-2");
  assert.deepEqual(onOrigin!.link, { kind: "task", id: follow.id, openable: true });

  store.deleteTask(task.id);
  assert.equal(store.getTask(follow.id).origin!.taskKey, null, "a deleted origin has no key");
});

test("a task filed from a plain session links to the session until it's archived", () => {
  const { store } = setup();
  const spun = store.createTask({
    title: "Tidy logs", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo",
    origin: { via: "agent", agentId: "s1", taskId: null, title: "Debugging imports" },
  });
  assert.deepEqual(store.events(spun.id)[0]!.link, { kind: "agent", id: "s1", openable: true });
  store.markAgentArchived("s1");
  assert.deepEqual(store.events(spun.id)[0]!.link, { kind: "agent", id: "s1", openable: false });
  assert.equal(store.events(spun.id)[0]!.summary, "Created from “Debugging imports”");
});

test("a missed archive is caught by the reconciler", async () => {
  const { store } = setup();
  const spun = store.createTask({
    title: "Tidy logs", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo",
    origin: { via: "agent", agentId: "s1", taskId: null, title: "Debugging imports" },
  });
  store.createTask({
    title: "Other", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo",
    origin: { via: "agent", agentId: "s2", taskId: null, title: "Still open" },
  });
  assert.deepEqual(store.liveOriginAgentIds().sort(), ["s1", "s2"]);
  const archivedAt: Record<string, string | null> = { s1: "2026-10-07T00:00:00Z", s2: null };
  const paseo = { agents: { ref: (id: string) => ({ refresh: async () => ({ agent: { status: "idle", archivedAt: archivedAt[id] } }) }) } };
  await createReconciler(store)(paseo as unknown as Parameters<ReturnType<typeof createReconciler>>[0]);
  assert.equal(store.events(spun.id)[0]!.link!.openable, false);
  assert.deepEqual(store.liveOriginAgentIds(), ["s2"]);
});

type Paseo = Parameters<ReturnType<typeof createReconciler>>[0];
/** A Paseo whose agents all report these pending permission requests. */
const pendingPaseo = (pending: () => readonly unknown[]) =>
  ({ agents: { ref: () => ({ refresh: async () => ({ agent: { status: "running", pendingPermissions: pending() } }) }) } }) as unknown as Paseo;

function waitingSetup() {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  return { store, task, reconcile: (pending: readonly unknown[]) => createReconciler(store, 0)(pendingPaseo(() => pending)) };
}

test("the reconciler lists each question of an interactive question with its options, without the comment field", async () => {
  const { store, task, reconcile } = waitingSetup();
  await reconcile([
    {
      id: "r1", kind: "question", title: "Question",
      input: {
        questions: [
          { question: "Which DB?", header: "DB", options: [{ label: "Postgres" }] },
          { question: "  ", header: "Blank" },
          { question: "Keep the old table?", header: "Table", options: [{ label: "Yes" }] },
          { question: "Optional comment", header: "Comment" },
        ],
      },
      metadata: { commentHeader: "Comment" },
    },
  ]);
  const ball = store.getTask(task.id).ball;
  assert.equal(ball.state, "needs_me");
  assert.equal(ball.reason, "Agent asked a question");
  assert.equal(ball.message, null);
  assert.deepEqual(ball.questions, [
    { text: "Which DB?", recommended: null, options: [{ label: "Postgres", description: null }] },
    { text: "Keep the old table?", recommended: null, options: [{ label: "Yes", description: null }] },
  ]);
});

test("an interactive question without question text still says it's a question", async () => {
  for (const input of [undefined, { questions: "Which DB?" }, { questions: [null, 3, { header: "DB" }, { question: 42 }] }]) {
    const { store, task, reconcile } = waitingSetup();
    await reconcile([{ id: "r1", kind: "question", input }]);
    assert.deepEqual(store.getTask(task.id).ball, { state: "needs_me", reason: "Agent asked a question", since: store.agent("a1")!.stateAt, message: null, questions: [], replyTo: null });
  }
});

test("plan approvals and other requests are labelled by their kind", async () => {
  const expected: Record<string, string> = {
    plan: "Agent wants plan approval",
    tool: "Agent needs permission",
    mode: "Agent needs permission",
    other: "Agent needs permission",
    surprise: "Agent needs permission",
  };
  for (const [kind, reason] of Object.entries(expected)) {
    const { store, task, reconcile } = waitingSetup();
    await reconcile([{ id: "r1", kind, input: { questions: [{ question: "Not a question" }] }, metadata: { planText: "The plan" } }]);
    const ball = store.getTask(task.id).ball;
    assert.deepEqual([ball.state, ball.reason, ball.message], ["needs_me", reason, null], kind);
  }
});

test("an agent already waiting before waits had a kind gets its label at the next reconcile, without resetting since", async () => {
  const { store, task, reconcile } = waitingSetup();
  store.setAgentState("a1", "permission", { summary: "Agent asked for permission", dedupeKey: "a1:perm:r1" });
  const since = store.getTask(task.id).ball.since;
  const events = store.events(task.id).length;

  const pending = [{ id: "r1", kind: "question", input: { questions: [{ question: "Which DB?" }] } }];
  await reconcile(pending);
  assert.deepEqual(store.getTask(task.id).ball, {
    state: "needs_me", reason: "Agent asked a question", since, message: null, questions: [{ text: "Which DB?", recommended: null, options: [] }], replyTo: null,
  });
  assert.equal(store.events(task.id).length, events);

  await reconcile(pending);
  assert.equal(store.agent("a1")!.stateAt, since);
  assert.equal(store.events(task.id).length, events);
});

test("of several pending requests, the newest decides", async () => {
  const { store, task, reconcile } = waitingSetup();
  await reconcile([{ id: "r1", kind: "tool" }, { id: "r2", kind: "plan", metadata: { planText: "The plan" } }]);
  assert.equal(store.getTask(task.id).ball.reason, "Agent wants plan approval");
});

test("a missing origin task doesn't stop the new task", () => {
  const { store } = setup();
  const spun = store.createTask({
    title: "Orphan", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo",
    origin: { via: "agent", agentId: "a9", taskId: "tsk_gone", title: "Gone" },
  });
  assert.equal(store.events(spun.id)[0]!.link!.openable, false);
});

test("tasks created on the board have no origin or links", () => {
  const { store, task } = setup();
  assert.equal(task.origin, null);
  assert.equal(store.events(task.id)[0]!.link, null);
});

test("a task re-bound after its workspace was forgotten keeps its original base branch", () => {
  const { store, task } = setup();
  store.bindWorkspace(task.id, "wks_1", "/worktrees/a", "release/2");
  store.forgetWorkspace(task.id);
  assert.equal(store.baseBranch(task.id), "release/2");
  store.bindWorkspace(task.id, "wks_2", "/worktrees/b", "main");
  assert.equal(store.getTask(task.id).workspaceId, "wks_2");
  assert.equal(store.baseBranch(task.id), "release/2");
});

test("{prev.outcome} keeps the newest done or issues report after that agent starts another turn", () => {
  const { store, task } = setup();
  store.attachAgent({ taskId: task.id, agentId: "plan", stepId: "plan", role: "step", title: null, state: "working" });
  store.attachAgent({ taskId: task.id, agentId: "build", stepId: "build", role: "step", title: null, state: "working" });
  store.setOutcome("plan", { kind: "done", message: "Spec" });
  store.setOutcome("build", { kind: "done", message: "Implemented" });
  // A requested-changes turn starting clears the agent's current report, not its history.
  store.setOutcome("build", null);
  assert.equal(store.previousOutcome(task.id), "Implemented");
  store.setOutcome("build", { kind: "question", message: "Which pager?" });
  assert.equal(store.previousOutcome(task.id), "Implemented");
});

test("a reported question list is kept with the agent's report until it's cleared", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  const questions = [{ text: "Which DB?", recommended: "Postgres", options: [{ label: "Postgres", description: null }, { label: "SQLite", description: "Simpler" }] }];
  store.setOutcome("a1", { kind: "question", message: "Before I build:", questions });
  store.setAgentState("a1", "finished", { summary: "Turn finished", lastMessage: "1. Which DB?" });
  assert.deepEqual(store.agent("a1")!.outcome, { kind: "question", message: "Before I build:", questions });
  assert.deepEqual(store.getTask(task.id).ball.questions, questions);

  store.setOutcome("a1", null);
  assert.equal(store.agent("a1")!.outcome, null);
  store.setOutcome("a1", { kind: "question", message: "Which DB?" });
  assert.deepEqual(store.agent("a1")!.outcome, { kind: "question", message: "Which DB?" }, "a report without a list has none");
  assert.deepEqual(store.getTask(task.id).ball.questions, []);
});

test("the history keeps a reported question list: the timeline names the first question, and the latest report has them all", () => {
  const { store, task } = setup();
  store.attachAgent({ taskId: task.id, agentId: "g1", stepId: "define", role: "step", title: null, state: "working" });
  const questions = [{ text: "Which DB?\nWe have two.", recommended: "Postgres", options: [] }, { text: "Keep the old API?", recommended: null, options: [] }];
  store.setOutcome("g1", { kind: "question", message: "Before I plan:", questions });
  assert.equal(store.events(task.id)[0]!.summary, "Reported question: Which DB?");
  store.setOutcome("g1", null);
  assert.deepEqual(store.latestOutcome(task.id), { stepId: "define", kind: "question", message: "Before I plan:", questions });
  store.setOutcome("g1", { kind: "done", message: "Plan" });
  assert.deepEqual(store.latestOutcome(task.id), { stepId: "define", kind: "done", message: "Plan" }, "a report without a list has none");
});

/** A Store on a real TrackRegistry whose folder holds a user track with a human step. */
function setupWithUserTrack(humanStepName = "Check") {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 9, 7, 0, 0, tick++)).toISOString();
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  const file = join(dir, "docs.yaml");
  const writeTrack = (name: string) =>
    writeFileSync(file, `id: docs\nname: Docs\ncolumns:\n  - { id: draft, name: Draft, prompt: Draft it, exit: approve }\n  - { id: check, name: ${name}, exit: human }\n`);
  writeTrack(humanStepName);
  const store = new Store(new DatabaseSync(":memory:"), new TrackRegistry(dir), now);
  return { store, file, writeTrack };
}

test("the board lists each task exactly as getTask reads it", () => {
  const { store } = setupWithUserTrack();
  const create = (title: string, trackId = "feature") => store.createTask({ title, description: "", trackId, projectPath: "/repo", projectName: "repo" }).id;

  const backlog = create("Backlog card");

  const working = create("Working card");
  store.moveTask(working, "build");
  store.attachAgent({ taskId: working, agentId: "w1", stepId: "build", role: "step", title: "Build", state: "working" });

  const gated = create("Gated card");
  store.moveTask(gated, "plan");
  store.attachAgent({ taskId: gated, agentId: "g1", stepId: "plan", role: "step", title: "Plan", state: "working" });
  store.setOutcome("g1", { kind: "done", message: "Plan ready" });
  store.setAgentState("g1", "finished", { summary: "Turn finished", lastMessage: "Here's the plan", dedupeKey: "g1:t1" });
  store.setGate(gated, "approval", "Waiting for approval");

  const archived = create("Card with an archived session");
  store.moveTask(archived, "build");
  store.attachAgent({ taskId: archived, agentId: "x1", stepId: "build", role: "step", title: "Old", state: "finished" });
  store.attachAgent({ taskId: archived, agentId: "x2", stepId: "build", role: "step", title: "New", state: "working" });
  store.setAgentState("x2", "finished", { summary: "Turn finished", dedupeKey: "x2:t1" });
  store.setAgentState("x1", "archived");

  const edited = create("Edited card");
  store.updateTask(edited, { description: "Now with details" }, "claude");

  const attached = create("Card with attachments");
  store.addAttachment(attached, { name: "a.png", size: 1, mime: "image/png" });
  store.addAttachment(attached, { name: "b.png", size: 2, mime: "image/png" });

  const held = create("Done card");
  store.moveTask(held, "done");
  const wrapup = store.beginWrapup(held, [{ kind: "archive-workspace" }], { state: "running" });
  store.updateWrapup(wrapup.id, { state: "held", detail: "3 uncommitted files" });

  const user = create("Docs card", "docs");
  store.moveTask(user, "check");

  const ids = [backlog, working, gated, archived, edited, attached, held, user];
  const board = store.listTasks();
  assert.deepEqual(board, ids.map((id) => store.getTask(id)));
  // The mix covers what each card is built from, so the comparison above can't pass on empty fields.
  const byId = new Map(board.map((t) => [t.id, t]));
  assert.equal(byId.get(working)!.ball.state, "working");
  assert.equal(byId.get(gated)!.ball.reason, "Plan ready for approval");
  assert.equal(byId.get(archived)!.currentAgentId, "x2");
  assert.equal(byId.get(edited)!.definitionAuthor, "claude");
  assert.equal(byId.get(attached)!.attachmentCount, 2);
  assert.equal(byId.get(held)!.ball.reason, "Cleanup held: 3 uncommitted files");
  assert.equal(byId.get(user)!.ball.reason, "Ready for you: Check");
  assert.equal(byId.get(backlog)!.definitionAuthor, "you");
  assert.equal(byId.get(backlog)!.currentAgentId, null);
  assert.equal(byId.get(backlog)!.attachmentCount, 0);
});

test("an edited track file shows on the next board refresh", () => {
  const { store, file, writeTrack } = setupWithUserTrack("Check");
  const id = store.createTask({ title: "Docs card", description: "", trackId: "docs", projectPath: "/repo", projectName: "repo" }).id;
  store.moveTask(id, "check");
  assert.equal(store.listTasks()[0]!.ball.reason, "Ready for you: Check");

  writeTrack("Proofread");
  const later = new Date(Date.now() + 5000);
  utimesSync(file, later, later);
  assert.equal(store.listTasks()[0]!.ball.reason, "Ready for you: Proofread");
  assert.equal(store.getTask(id).ball.reason, "Ready for you: Proofread");
});

test("tasks are numbered in one sequence across tracks and projects, keyed by their track", () => {
  const { store, task } = setup();
  const bug = store.createTask({ title: "Crash", description: "", trackId: "bugfix", projectPath: "/other", projectName: "other" });
  const research = store.createTask({ title: "Which DB?", description: "", trackId: "research", projectPath: "/repo", projectName: "repo" });
  assert.deepEqual([task.key, bug.key, research.key], ["FEAT-1", "BUG-2", "RES-3"]);
  assert.deepEqual(store.listTasks().map((t) => t.key), ["FEAT-1", "BUG-2", "RES-3"]);
});

test("deleting the newest task doesn't free its number", () => {
  const db = new DatabaseSync(":memory:");
  const store = new Store(db, builtinTracks);
  const create = () => store.createTask({ title: "x", description: "", trackId: "feature", projectPath: "/r", projectName: "r" });
  create();
  store.deleteTask(create().id);
  assert.equal(create().key, "FEAT-3");
  store.deleteTask(store.listTasks().at(-1)!.id);
  assert.equal(new Store(db, builtinTracks).createTask({ title: "y", description: "", trackId: "feature", projectPath: "/r", projectName: "r" }).key, "FEAT-4");
});

test("a task without a number shows its id", () => {
  const db = new DatabaseSync(":memory:");
  const first = new Store(db, builtinTracks);
  first.createTask({ title: "x", description: "", trackId: "feature", projectPath: "/r", projectName: "r" });
  db.exec(`insert into tasks (id, title, description, track_id, column_id, project_path, project_name, created_at, updated_at)
    values ('tsk_other', 'Other', '', 'bugfix', 'backlog', '/r', 'r', '2026-10-07T00:00:00Z', '2026-10-07T00:00:00Z')`);
  assert.equal(first.getTask("tsk_other").key, "tsk_other");
});

test("a user track's key prefixes its tasks; without one the prefix comes from its id", () => {
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  writeFileSync(join(dir, "docs.yaml"), "id: docs\nname: Docs\nkey: DOC\ncolumns:\n  - { id: draft, name: Draft, prompt: Draft it }\n");
  writeFileSync(join(dir, "ops.yaml"), "id: ops\nname: Ops\ncolumns:\n  - { id: run, name: Run, prompt: Run it }\n");
  writeFileSync(join(dir, "feature.yaml"), "id: feature\nname: My feature\ncolumns:\n  - { id: build, name: Build, prompt: Build it }\n");
  const store = new Store(new DatabaseSync(":memory:"), new TrackRegistry(dir));
  const create = (trackId: string) => store.createTask({ title: "x", description: "", trackId, projectPath: "/r", projectName: "r" }).key;
  assert.deepEqual([create("docs"), create("ops"), create("feature")], ["DOC-1", "OPS-2", "FEAT-3"]);
});

test("findTask resolves a key in any form, by its number, and a task id", () => {
  const { store } = setup();
  const bug = store.createTask({ title: "Crash", description: "", trackId: "bugfix", projectPath: "/repo", projectName: "repo" });
  for (const ref of ["BUG-2", "bug-2", "#2", "2", " `BUG-2` ", bug.id]) assert.equal(store.findTask(ref)?.id, bug.id, ref);
  // The number decides; the reply's own key says which task it really is.
  assert.equal(store.findTask("FEAT-2")?.key, "BUG-2");
  for (const ref of ["BUG-99", "tsk_missing", "garbage", ""]) assert.equal(store.findTask(ref), null, ref);
});

test("latestOutcome is the newest report of any kind, with its step", () => {
  const { store, task } = setup();
  assert.equal(store.latestOutcome(task.id), null);
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  store.setOutcome("a1", { kind: "done", message: "Built" });
  store.setOutcome("a1", { kind: "question", message: "Which DB?" });
  assert.deepEqual(store.latestOutcome(task.id), { stepId: "build", kind: "question", message: "Which DB?" });
});

test("board cards are the tasks without their definitions, in the same order", () => {
  const { store, task } = setup();
  store.updateTask(task.id, { description: "A long definition the board never shows" }, "you");
  const bug = store.createTask({ title: "Crash", description: "Steps to reproduce", trackId: "bugfix", projectPath: "/repo", projectName: "repo" });
  const cards = store.listCards();
  assert.deepEqual(cards.map((c) => c.id), [task.id, bug.id]);
  for (const card of cards) {
    assert.ok(!("description" in card));
    assert.ok(!("prChecks" in card), "cards show no PR checks");
    assert.ok("prConflictsWith" in card, "cards show PR conflicts");
    const { description: _, prChecks: __, ...rest } = store.getTask(card.id);
    assert.deepEqual(card, rest);
  }
});

test("stepCounts counts a track's tasks per step", () => {
  const { store, task } = setup();
  const other = store.createTask({ title: "Second", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.createTask({ title: "Elsewhere", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  store.moveTask(other.id, "build");
  assert.deepEqual(store.stepCounts("feature"), { backlog: 1, build: 1 });
  assert.ok(task);
});

test("searchTasks finds tasks by title, key or definition, with the board's matching rules", () => {
  const { store, task } = setup();
  store.updateTask(task.id, { description: "See [the runbook](https://example.com/deploy)." }, "you");
  const bug = store.createTask({ title: "Crash on deploy", description: "", trackId: "bugfix", projectPath: "/repo", projectName: "repo" });
  const ids = (query: string) => store.searchTasks(query).ids;
  // Only the definition says "runbook", and a link counts by its label, not its URL.
  assert.deepEqual(ids("RUNBOOK"), [task.id]);
  assert.deepEqual(ids("deploy"), [bug.id]);
  // Words may span the title and the definition.
  assert.deepEqual(ids("runbook playlist"), [task.id]);
  assert.deepEqual(ids(bug.key), [bug.id]);
  assert.deepEqual(ids("nothing like this"), []);
  // A blank query isn't a search, so it names no task.
  assert.deepEqual(store.searchTasks("  "), { ids: [], tasks: [] });
});

test("searchTasks gives live matches as ids and settled matches as cards, without their definitions", () => {
  const { store, task } = setup();
  const make = (title: string) => store.createTask({ title, description: "Import the playlist", trackId: "feature", projectPath: "/repo", projectName: "repo" }).id;
  const done = make("Shipped import");
  store.moveTask(done, "done");
  const archived = make("Old import");
  store.archiveTask(archived, "you");
  const failed = make("Wrapping import");
  store.moveTask(failed, "done");
  store.beginWrapup(failed, [{ kind: "archive-workspace" }], { state: "failed", detail: "gone" });

  const found = store.searchTasks("import");
  assert.deepEqual(new Set(found.ids), new Set([task.id, failed]));
  assert.deepEqual(new Set(found.tasks.map((t) => t.id)), new Set([done, archived]));
  assert.ok(found.tasks.every((t) => !("description" in t) && !("prChecks" in t)));
  assert.equal(found.tasks.find((t) => t.id === archived)?.archivedAt !== null, true);
});

test("a hook agent counts its rounds per step and hook, and isn't a run of the step", () => {
  const { store, task } = setup();
  assert.equal(store.hookRunCount(task.id, "test", "QA"), 0);
  store.attachAgent({ taskId: task.id, agentId: "qa-1", stepId: "test", role: "hook", hook: "QA", title: "QA", state: "working" });
  assert.equal(store.hookRunCount(task.id, "test", "QA"), 1);
  assert.equal(store.hookRunCount(task.id, "test", "Other"), 0);
  assert.equal(store.lastAgentForStep(task.id, "test"), null);
  assert.deepEqual([store.agent("qa-1")?.role, store.agent("qa-1")?.hook], ["hook", "QA"]);
  assert.equal(store.events(task.id)[0]?.summary, "QA agent started: QA");
});

test("Request changes feedback waits for the step's next hook session, and only the newest counts", () => {
  const { store, task } = setup();
  store.attachAgent({ taskId: task.id, agentId: "qa-1", stepId: "test", role: "hook", hook: "QA", title: "QA", state: "working" });
  assert.equal(store.pendingFeedback(task.id, { stepId: "test", hook: "QA" }), null);
  store.recordRun(task.id, "build", "b1", { from: "test", returnTo: "test", feedback: "Pager skips the last page\nRepro: 21 items" });
  assert.equal(store.pendingFeedback(task.id, { stepId: "test", hook: "QA" }), "Pager skips the last page\nRepro: 21 items");
  store.recordRun(task.id, "build", "b2", { from: "test", returnTo: null, feedback: "Also the header" });
  assert.equal(store.pendingFeedback(task.id, { stepId: "test", hook: "QA" }), "Also the header");
  store.attachAgent({ taskId: task.id, agentId: "qa-2", stepId: "test", role: "hook", hook: "QA", title: "QA", state: "working" });
  assert.equal(store.pendingFeedback(task.id, { stepId: "test", hook: "QA" }), null, "a hook session has started since");
  assert.equal(store.pendingFeedback(task.id, { stepId: "decide", hook: "QA" }), null);
});

test("a step's round counts all its runs; its feedback is the newest sent since it last ran", () => {
  const { store, task } = setup();
  assert.equal(store.stepRunCount(task.id, "qa"), 0);
  assert.equal(store.pendingFeedback(task.id, { stepId: "qa" }), null);
  store.recordRun(task.id, "qa", "q1");
  store.recordRun(task.id, "build", "b1", { from: "test", returnTo: null, feedback: "Pager skips the last page" });
  assert.equal(store.pendingFeedback(task.id, { stepId: "qa" }), "Pager skips the last page");
  assert.equal(store.pendingFeedback(task.id, { stepId: "build" }), null, "Build has run since");
  store.recordRun(task.id, "qa", "q2");
  assert.equal(store.stepRunCount(task.id, "qa"), 2);
  assert.equal(store.pendingFeedback(task.id, { stepId: "qa" }), null);
});

test("Request changes feedback reaches every hook of the step, not just the first to start", () => {
  const { store, task } = setup();
  store.recordRun(task.id, "build", "b1", { from: "test", returnTo: "test", feedback: "Pager skips the last page" });
  store.attachAgent({ taskId: task.id, agentId: "qa-1", stepId: "test", role: "hook", hook: "QA", title: "QA", state: "working" });
  assert.equal(store.pendingFeedback(task.id, { stepId: "test", hook: "QA" }), null);
  assert.equal(store.pendingFeedback(task.id, { stepId: "test", hook: "Screenshots" }), "Pager skips the last page");
});

test("a move can say why: the timeline line ends with the reason", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "backlog", "you", "bugfix", { reason: "track deleted" });
  assert.equal(store.events(task.id)[0]!.summary, "Moved by you: Feature · Backlog → Bug fix · Backlog (track deleted)");
});

test("a Done task moved to another track's Done keeps its held or kept workspace", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "done");
  const wrapup = store.beginWrapup(task.id, [{ kind: "archive-workspace" }], { state: "running" });
  store.updateWrapup(wrapup.id, { state: "held", detail: "3 uncommitted files" });
  const moved = store.moveTask(task.id, "done", "you", "bugfix", { reason: "track deleted" });
  assert.equal(moved.trackId, "bugfix");
  assert.deepEqual([moved.wrapup?.state, moved.wrapup?.detail], ["held", "3 uncommitted files"]);
});

test("after a task moves to another track its old key still finds it, by number", () => {
  const { store, task } = setup();
  assert.equal(task.key, "FEAT-1");
  store.moveTask(task.id, "backlog", "you", "bugfix");
  const found = store.findTask("FEAT-1")!;
  assert.equal(found.id, task.id);
  assert.equal(found.key, "BUG-1");
});

test("a wrap-up is the task's current one until the task leaves Done, and shows its progress counting the snapshot", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "done");
  const wrapup = store.beginWrapup(task.id, [{ kind: "agent", name: "Retro", prompt: "Write a retro" }, { kind: "archive-workspace" }], { state: "running" });
  assert.deepEqual(store.getTask(task.id).wrapup, { position: 2, total: 3, name: "Retro", kind: "agent", state: "running", detail: null, agentId: null, run: null });
  assert.equal(store.updateWrapup(wrapup.id, { position: 1, state: "held", detail: "1 unpushed commit" }), true);
  assert.deepEqual(store.getTask(task.id).wrapup, { position: 3, total: 3, name: "Archive the workspace", kind: "archive-workspace", state: "held", detail: "1 unpushed commit", agentId: null, run: null });
  assert.deepEqual(store.openWrapupTaskIds(), [task.id]);

  store.moveTask(task.id, "test");
  assert.equal(store.getTask(task.id).wrapup, null);
  assert.equal(store.currentWrapup(task.id), null);
  assert.equal(store.updateWrapup(wrapup.id, { state: "done" }), false, "a wrap-up the task left is never written again");
  assert.deepEqual(store.openWrapupTaskIds(), []);
});

test("the pending questions are the ball's, and come with the agent that asked them", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  assert.equal(store.pendingQuestions(task.id), null);
  const older = [{ text: "Which DB?", recommended: null, options: [] }];
  const newer = [{ text: "Merge or overwrite?", recommended: "Merge", options: [] }];
  for (const [agentId, questions] of [["a1", older], ["a2", newer]] as const) {
    store.attachAgent({ taskId: task.id, agentId, stepId: "build", role: "step", title: "Build", state: "working" });
    store.setOutcome(agentId, { kind: "question", message: "", questions });
    store.setAgentState(agentId, "finished", { summary: "Agent finished", dedupeKey: `${agentId}:t1` });
  }
  assert.deepEqual(store.pendingQuestions(task.id), { agentId: "a2", questions: newer, replyTo: "message", prompt: null });
  assert.deepEqual(store.getTask(task.id).ball.questions, newer);
});

test("a waiting agent's prompt identity is kept, makes its questions answerable, and a re-read that only changes it still records it", async () => {
  const { store, task, reconcile } = waitingSetup();
  const request = (id: string) => ({ id, kind: "question", input: { questions: [{ question: "Which DB?", header: "DB", options: [{ label: "Postgres" }] }] } });
  await reconcile([request("r1")]);
  const questions = [{ text: "Which DB?", recommended: null, options: [{ label: "Postgres", description: null }] }];
  assert.equal(store.getTask(task.id).ball.replyTo, "prompt");
  assert.deepEqual(store.pendingQuestions(task.id), { agentId: "a1", questions, replyTo: "prompt", prompt: { requestId: "r1", headers: ["DB"] } });
  await reconcile([request("r2")]);
  assert.deepEqual(store.agent("a1")!.wait?.prompt, { requestId: "r2", headers: ["DB"] });
  store.setAgentState("a1", "working");
  assert.equal(store.pendingQuestions(task.id), null);
});

test("a wait recorded before prompts kept their identity can't be answered", () => {
  const db = new DatabaseSync(":memory:");
  const first = new Store(db, builtinTracks);
  const task = first.createTask({ title: "x", description: "", trackId: "feature", projectPath: "/r", projectName: "r" });
  first.moveTask(task.id, "build");
  first.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: null, state: "working" });
  db.exec(`update task_agents set state = 'permission', wait_kind = 'question', wait_prompt = null, wait_questions = '[{"text":"Which DB?","recommended":null,"options":[]}]'`);

  const store = new Store(db, builtinTracks);
  assert.equal(store.getTask(task.id).ball.replyTo, null, "recorded before prompts kept their identity");
  const wait = { kind: "question" as const, message: null, questions: [{ text: "Which DB?", recommended: null, options: [] }], prompt: { requestId: "r1", headers: ["DB"] } };
  store.setAgentState("a1", "permission", { wait });
  assert.deepEqual(store.agent("a1")!.wait, wait);
});

test("a waiting agent's permission request is kept, makes it answerable, and comes with the agent that waits", async () => {
  const { store, task, reconcile } = waitingSetup();
  assert.equal(store.pendingRequest(task.id), null);
  await reconcile([{ id: "r1", kind: "tool", name: "Bash", detail: { type: "shell", command: "npm test" } }]);
  const request = { kind: "permission", requestId: "r1", tool: "Bash", summary: "npm test", actions: [] };
  assert.deepEqual(store.getTask(task.id).ball.request, request);
  assert.deepEqual(store.pendingRequest(task.id), { agentId: "a1", request, message: null });
  await reconcile([{ id: "r2", kind: "tool", name: "Bash", detail: { type: "shell", command: "npm test" } }]);
  assert.equal(store.pendingRequest(task.id)?.request.requestId, "r2", "a re-read that only changes the request still records it");
  store.setAgentState("a1", "working");
  assert.equal(store.pendingRequest(task.id), null);
  assert.equal(store.getTask(task.id).ball.request, undefined);
});

test("a wait recorded before requests were kept can't be answered", () => {
  const db = new DatabaseSync(":memory:");
  const first = new Store(db, builtinTracks);
  const task = first.createTask({ title: "x", description: "", trackId: "feature", projectPath: "/r", projectName: "r" });
  first.moveTask(task.id, "build");
  first.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: null, state: "working" });
  db.exec("update task_agents set state = 'permission', wait_kind = 'permission', wait_request = null");

  const store = new Store(db, builtinTracks);
  assert.equal(store.getTask(task.id).ball.request, undefined, "recorded before requests were kept");
  assert.equal(store.pendingRequest(task.id), null);
  const wait = { kind: "permission" as const, message: null, questions: [], request: { requestId: "r1", tool: "Bash", summary: "ls", actions: [] } };
  store.setAgentState("a1", "permission", { wait });
  assert.deepEqual(store.agent("a1")!.wait, wait);
});

test("a wrap-up from before results were recorded reads as no results yet", () => {
  const db = new DatabaseSync(":memory:");
  const store = new Store(db, builtinTracks);
  const task = store.createTask({ title: "Old wrap-up", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.beginWrapup(task.id, [{ kind: "archive-workspace" }], { state: "held", detail: "3 uncommitted files" });
  db.exec("update wrapups set results = null");
  const reopened = new Store(db, builtinTracks);
  assert.deepEqual(reopened.currentWrapup(task.id)?.results, []);
});

test("advancing a wrap-up from before results were recorded keeps each result at its action's index", () => {
  const db = new DatabaseSync(":memory:");
  const store = new Store(db, builtinTracks);
  const task = store.createTask({ title: "Old wrap-up", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.beginWrapup(task.id, [{ kind: "archive-sessions" }, { kind: "archive-workspace" }], { state: "held", detail: null });
  const wrapup = store.currentWrapup(task.id)!;
  db.prepare("update wrapups set position = 1, results = null where id = ?").run(wrapup.id);
  assert.ok(store.advanceWrapup(wrapup.id, "skipped"));
  assert.deepEqual(store.currentWrapup(task.id)?.results.map((r) => r.result), ["done", "skipped"]);
});

test("an agent's edit links its renamed and described events to the agent", () => {
  const { store, task } = setup();
  store.updateTask(task.id, { title: "Playlist sync", description: "New" }, "Build agent", { link: { kind: "agent", id: "a1" } });
  const [described, renamed] = store.events(task.id);
  assert.equal(renamed!.summary, "Renamed by Build agent to “Playlist sync”");
  assert.deepEqual(renamed!.link, { kind: "agent", id: "a1", openable: true });
  assert.equal(described!.summary, "Definition updated by Build agent");
  assert.deepEqual(described!.link, { kind: "agent", id: "a1", openable: true });
});

test("archiving keeps the task where and as it was, off the board until unarchived", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.updateTask(task.id, { description: "Import playlists" });
  const archived = store.archiveTask(task.id, "you");
  assert.ok(archived.archivedAt);
  assert.equal(archived.stepId, "build");
  assert.equal(archived.description, "Import playlists");
  assert.equal(archived.key, task.key);
  assert.equal(store.events(task.id)[0]!.summary, "Archived by you");
  assert.equal(store.listCards()[0]!.archivedAt, archived.archivedAt);
  assert.throws(() => store.moveTask(task.id, "review"), { message: `${task.key} is archived. Unarchive it first.` });
  const back = store.unarchiveTask(task.id);
  assert.equal(back.archivedAt, null);
  assert.equal(back.stepId, "build");
  assert.equal(store.events(task.id)[0]!.summary, "Unarchived by you");
  store.moveTask(task.id, "review");
});

test("an agent's archive names and links the agent; archiving an archived task changes nothing", () => {
  const { store, task } = setup();
  store.archiveTask(task.id, { label: "session “Debug imports”", agentId: "s1" });
  const event = store.events(task.id)[0]!;
  assert.equal(event.summary, "Archived by session “Debug imports”");
  assert.deepEqual(event.link, { kind: "agent", id: "s1", openable: true });
  store.archiveTask(task.id, "you");
  assert.equal(store.events(task.id).filter((e) => e.kind === "archived").length, 1);
});

test("archiving waits for work in flight: a working session, a permission prompt, a deploy, a check, a Done action", () => {
  const cases: [string, (store: Store, id: string) => void][] = [
    ["working", (store, id) => store.attachAgent({ taskId: id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" })],
    ["permission", (store, id) => store.attachAgent({ taskId: id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "permission" })],
    ["deploy", (store, id) => void store.beginDeploy({ taskId: id, kind: "deploy", command: "./deploy.sh", env: [], deadline: 0, timeoutMinutes: 15, summary: "Deploy started" })],
    ["check", (store, id) => void store.beginDeploy({ taskId: id, kind: "check", command: "./check.sh", env: [], deadline: 0, timeoutMinutes: 15, summary: "Check started" })],
    ["done action", (store, id) => void store.beginWrapup(id, [{ kind: "archive-workspace" }], { state: "running" })],
  ];
  for (const [name, start] of cases) {
    const { store, task } = setup();
    start(store, task.id);
    assert.throws(() => store.archiveTask(task.id, "you"), ArchiveRefusedError, name);
    assert.equal(store.getTask(task.id).archivedAt, null, name);
  }
  const { store, task } = setup();
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  assert.throws(() => store.archiveTask(task.id, "you"), /working.*Wait/);
  store.setAgentState("a1", "finished");
  store.archiveTask(task.id, "you");
});

test("archiving waits for a start still in flight, and a start refuses an archived task", async () => {
  const { store, task } = setup();
  let finish!: () => void;
  const starting = store.whileStarting(task.id, () => new Promise<void>((resolve) => (finish = resolve)));
  assert.throws(() => store.archiveTask(task.id, "you"), ArchiveRefusedError);
  finish();
  await starting;
  store.archiveTask(task.id, "you");
  await assert.rejects(store.whileStarting(task.id, async () => {}), /is archived/);
});

test("archived tasks' open wrap-ups wait, and an archived task can still be deleted", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "done");
  store.beginWrapup(task.id, [{ kind: "archive-workspace" }], { state: "held", detail: "3 uncommitted files" });
  assert.deepEqual(store.openWrapupTaskIds(), [task.id]);
  store.archiveTask(task.id, "you");
  assert.deepEqual(store.openWrapupTaskIds(), []);
  store.unarchiveTask(task.id);
  assert.deepEqual(store.openWrapupTaskIds(), [task.id]);
  store.archiveTask(task.id, "you");
  store.deleteTask(task.id);
  assert.equal(store.hasTask(task.id), false);
});

test("liveSessions maps each live session of a task in a workspace to its key and ball, for the composer's task chip", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.bindWorkspace(task.id, "wks_1", null);
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  store.attachAgent({ taskId: task.id, agentId: "chat", stepId: null, role: "adhoc", title: null, state: "finished" });
  store.attachAgent({ taskId: task.id, agentId: "gone", stepId: "build", role: "step", title: "Build", state: "archived" });
  const other = store.createTask({ title: "No workspace yet", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.attachAgent({ taskId: other.id, agentId: "loose", stepId: null, role: "adhoc", title: null, state: "working" });
  const key = store.getTask(task.id).key;
  assert.deepEqual(
    store.liveSessions().sort((a, b) => a.agentId.localeCompare(b.agentId)),
    [
      { agentId: "a1", workspaceId: "wks_1", taskId: task.id, key, title: "Playlist import", ball: "working", step: "Build", hasPr: false },
      { agentId: "chat", workspaceId: "wks_1", taskId: task.id, key, title: "Playlist import", ball: "working", step: "Build", hasPr: false },
    ],
  );

  store.setAgentState("a1", "finished", { summary: "Turn finished", lastMessage: "Merge or overwrite?", dedupeKey: "a1:t1" });
  assert.equal(store.liveSessions().find((s) => s.agentId === "a1")?.ball, "needs_me");

  store.archiveTask(task.id, "you");
  assert.deepEqual(store.liveSessions(), [], "an archived task's sessions get no chip");
});

test("needsYouCount counts the board's Needs you: your ball or a failed agent, on tasks that aren't archived", () => {
  const { store, task } = setup();
  const make = (title: string) => store.createTask({ title, description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" }).id;
  const inBuild = (id: string, agentId: string, state: "working" | "finished" | "failed") => {
    store.moveTask(id, "build");
    store.attachAgent({ taskId: id, agentId, stepId: "build", role: "step", title: "Build", state });
  };
  inBuild(task.id, "w", "working");
  inBuild(make("Finished"), "f", "finished");
  inBuild(make("Failed"), "x", "failed");
  const gated = make("Gated");
  inBuild(gated, "g", "finished");
  store.setOutcome("g", { kind: "done", message: "Built" });
  store.setGate(gated, "approval", "Waiting for approval");
  const archived = make("Archived");
  inBuild(archived, "a", "finished");
  store.archiveTask(archived, "you");
  make("Backlog");
  store.moveTask(make("Done"), "done");

  assert.equal(store.needsYouCount(), 3);
  const board = store.listCards().filter(waitsOnYou);
  assert.equal(store.needsYouCount(), board.length);
});

test("needsYouCards holds the board's Needs you, a held cleanup on Done included, and leaves out plain Done, archived and parked tasks", () => {
  const { store, task } = setup();
  const make = (title: string) => store.createTask({ title, description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" }).id;
  const finished = (id: string, agentId: string) => {
    store.moveTask(id, "build");
    store.attachAgent({ taskId: id, agentId, stepId: "build", role: "step", title: "Build", state: "finished" });
  };
  finished(task.id, "a1");
  const parked = make("Parked");
  finished(parked, "a2");
  store.parkTask(parked, store.getTask(parked).ball);
  const held = make("Held cleanup");
  store.moveTask(held, "done");
  store.beginWrapup(held, [{ kind: "archive-workspace" }], { state: "held", detail: "3 uncommitted files" });
  const plain = make("Plain done");
  store.moveTask(plain, "done");
  const archived = make("Archived");
  finished(archived, "a3");
  store.archiveTask(archived, "you");

  const ids = store.needsYouCards().map((t) => t.id);
  assert.deepEqual(new Set(ids), new Set([task.id, held]));
  assert.deepEqual(new Set(ids), new Set(store.listCards().filter((t) => !t.archivedAt && needsYouNow(t)).map((t) => t.id)));
  assert.equal(store.needsYouCount(), ids.length);
});

test("previewTasks gives one track's live tasks first, then the newest settled ones, up to the limit", () => {
  const { store, task } = setup();
  const make = (title: string, trackId = "feature") => store.createTask({ title, description: "", trackId, projectPath: "/repo", projectName: "repo" }).id;
  const older = make("Older done");
  store.moveTask(older, "done");
  const newer = make("Newer done");
  store.moveTask(newer, "done");
  const archived = make("Archived");
  store.archiveTask(archived, "you");
  make("Another track", "bugfix");
  // Touched last, but settled tasks still come after the live one.
  store.updateTask(newer, { title: "Newer done, renamed" }, "you");

  assert.deepEqual(store.previewTasks("feature", 3).map((t) => t.id), [task.id, newer, archived]);
  assert.deepEqual(store.previewTasks("feature", 10).map((t) => t.id), [task.id, newer, archived, older]);
  assert.deepEqual(store.previewTasks("feature", 1)[0], { id: task.id, key: task.key, title: "Playlist import", step: "Backlog" });
});

test("previewTasks finds the tasks of a track whose tasks are all in Done", () => {
  const { store } = setup();
  const id = store.createTask({ title: "Shipped", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" }).id;
  store.moveTask(id, "done");
  assert.deepEqual(store.previewTasks("quick", 6).map((t) => [t.title, t.step]), [["Shipped", "Done"]]);
});

// --- the board's poll: live tasks plus settled counts ---

/** One task per kind the poll tells apart, in Feature on /repo unless said otherwise. */
function pollSetup() {
  const { store, task } = setup();
  const make = (title: string, extra: { trackId?: string; projectPath?: string; projectName?: string } = {}) =>
    store.createTask({ title, description: "", trackId: extra.trackId ?? "feature", projectPath: extra.projectPath ?? "/repo", projectName: extra.projectName ?? "repo" }).id;
  const toDone = (id: string) => (store.moveTask(id, "done"), id);
  const failed = toDone(make("Failed action"));
  store.beginWrapup(failed, [{ kind: "archive-workspace" }], { state: "failed", detail: "gone" });
  const running = toDone(make("Wrapping up"));
  store.beginWrapup(running, [{ kind: "archive-workspace" }], { state: "running" });
  const held = toDone(make("Held cleanup"));
  store.beginWrapup(held, [{ kind: "archive-workspace" }], { state: "held", detail: "3 uncommitted files" });
  const finished = toDone(make("Finished wrap-up"));
  const w = store.beginWrapup(finished, [{ kind: "archive-workspace" }], { state: "running" });
  store.updateWrapup(w.id, { state: "done" });
  const plain = toDone(make("Plain done"));
  const bugDone = toDone(make("Bug done", { trackId: "bugfix" }));
  const otherDone = toDone(make("Elsewhere done", { projectPath: "/site", projectName: "site" }));
  const archived = make("Archived");
  store.archiveTask(archived, "you");
  const archivedDone = toDone(make("Archived done"));
  store.archiveTask(archivedDone, "you");
  return { store, make, toDone, ids: { backlog: task.id, failed, running, held, finished, plain, bugDone, otherDone, archived, archivedDone } };
}

test("boardPoll carries live tasks as cards: wrap-ups still running, held or failed included, plain Done and archived left out", () => {
  const { store, ids } = pollSetup();
  const poll = store.boardPoll();
  assert.deepEqual(new Set(poll.tasks.map((t) => t.id)), new Set([ids.backlog, ids.failed, ids.running, ids.held]));
  assert.ok(poll.tasks.every((t) => !("description" in t)));
});

test("boardPoll counts settled tasks per project and track: plain Done ones and archived ones", () => {
  const { store } = pollSetup();
  const groups = store.boardPoll().settled.map((g) => `${g.projectName} ${g.trackId} done=${g.done} archived=${g.archived}`).sort();
  assert.deepEqual(groups, ["repo bugfix done=1 archived=0", "repo feature done=2 archived=2", "site feature done=1 archived=0"]);
  assert.equal(store.boardPoll().settled.find((g) => g.projectName === "site")?.projectPath, "/site");
});

test("settledVersion changes when a task reaches Done, leaves it, is archived or unarchived, or a settled task is edited", () => {
  const { store, ids, make, toDone } = pollSetup();
  const version = () => store.boardPoll().settledVersion;
  const steps: [string, () => void][] = [
    ["reaching Done", () => toDone(make("New"))],
    ["a wrap-up finishing", () => store.updateWrapup(store.currentWrapup(ids.running)!.id, { state: "done" })],
    ["leaving Done", () => store.moveTask(ids.plain, "build")],
    ["archiving", () => store.archiveTask(ids.backlog, "you")],
    ["unarchiving", () => store.unarchiveTask(ids.archived)],
    ["editing a settled task", () => store.updateTask(ids.bugDone, { title: "Bug done, renamed" }, "you")],
  ];
  for (const [what, step] of steps) {
    const before = version();
    step();
    assert.notEqual(version(), before, what);
  }
  const before = version();
  store.updateTask(ids.held, { title: "Held, renamed" }, "you");
  assert.equal(version(), before, "a live task's edit comes with the poll's own cards");
});

test("settledVersion changes when a settled card's attachment or suggested count could have", () => {
  const { store, ids } = pollSetup();
  const version = () => store.boardPoll().settledVersion;
  store.attachAgent({ taskId: ids.plain, agentId: "a1", stepId: null, role: "adhoc", title: "Chat", state: "working" });
  const steps: [string, () => void][] = [
    ["attaching a file", () => store.addAttachment(ids.plain, { name: "shot.png", size: 1, mime: "image/png" })],
    ["removing it", () => store.removeAttachment(ids.plain, "shot.png")],
    ["a reported suggestion", () => store.setOutcome("a1", { kind: "done", message: "Done.", suggestions: [{ title: "Tidy logs", description: "Why.", trackId: null }] })],
    ["dismissing it", () => store.dismissSuggestion(store.suggestions(ids.plain)[0]!.id)],
    ["reopening it", () => store.reopenSuggestion(store.suggestions(ids.plain)[0]!.id)],
  ];
  for (const [what, step] of steps) {
    const before = version();
    step();
    assert.notEqual(version(), before, what);
  }
});

test("settledCards gives each project and track's newest three plain Done cards, a track's every one, or every archived card", () => {
  const { store, make, toDone, ids } = pollSetup();
  const more = [1, 2, 3].map((i) => toDone(make(`Done ${i}`)));
  const done = store.settledCards({ kind: "done" }).map((t) => t.id);
  // Feature on /repo: the three newest of five; the other groups have one each.
  assert.deepEqual(new Set(done), new Set([...more, ids.bugDone, ids.otherDone]));
  const feature = store.settledCards({ kind: "done", trackId: "feature" }).map((t) => t.id);
  assert.deepEqual(new Set(feature), new Set([...more, ids.finished, ids.plain, ids.otherDone]));
  const archived = store.settledCards({ kind: "archived" });
  assert.deepEqual(new Set(archived.map((t) => t.id)), new Set([ids.archived, ids.archivedDone]));
  assert.ok(archived.every((t) => t.archivedAt !== null && !("description" in t)));
});

// --- parked items ---

function finishedBuild() {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  store.setAgentState("a1", "finished", { summary: "Turn finished", lastMessage: "Merge or overwrite?", dedupeKey: "a1:t1" });
  return { store, id: task.id };
}

const parkOf = (ball: { state: BallState; reason: string; since: string | null }) => ({ state: ball.state, reason: ball.reason, since: ball.since });

test("parking a Needs you item takes it out of the sidebar count, without touching its timeline or updatedAt", () => {
  const { store, id } = finishedBuild();
  const before = store.getTask(id);
  assert.equal(before.parked, false);
  assert.equal(store.needsYouCount(), 1);
  const events = store.events(id).length;

  const parked = store.parkTask(id, parkOf(before.ball));
  assert.equal(parked.parked, true);
  assert.equal(parked.updatedAt, before.updatedAt);
  assert.equal(store.needsYouCount(), 0);
  assert.equal(store.needsYouCount(), store.listCards().filter(needsYouNow).length);
  assert.ok(waitsOnYou(parked), "a parked item is still a Needs you item");

  const unparked = store.unparkTask(id);
  assert.equal(unparked.parked, false);
  assert.equal(unparked.updatedAt, before.updatedAt);
  assert.equal(store.needsYouCount(), 1);
  assert.equal(store.events(id).length, events, "no timeline event");
  assert.throws(() => store.parkTask("tsk_missing", parkOf(before.ball)), TaskNotFoundError);
  assert.throws(() => store.unparkTask("tsk_missing"), TaskNotFoundError);
});

test("a park made for a ball the task no longer has does nothing", () => {
  const { store, id } = finishedBuild();
  const ball = store.getTask(id).ball;
  assert.equal(store.parkTask(id, { ...parkOf(ball), since: "2026-10-01T00:00:00.000Z" }).parked, false);
  assert.equal(store.needsYouCount(), 1);
  // The next park replaces the stale one.
  assert.equal(store.parkTask(id, parkOf(ball)).parked, true);
});

test("a park lifts by itself when the ball changes: a new turn, a report, a move", () => {
  const cases: [string, (store: Store, id: string) => void][] = [
    ["a new turn", (store) => {
      store.setAgentState("a1", "working", { summary: "Turn started", dedupeKey: "a1:t2" });
      store.setAgentState("a1", "finished", { summary: "Turn finished", lastMessage: "Done?", dedupeKey: "a1:t3" });
    }],
    ["a report", (store) => void store.setOutcome("a1", { kind: "question", message: "Which one?" })],
    ["a move", (store, id) => void store.moveTask(id, "test")],
  ];
  for (const [what, change] of cases) {
    const { store, id } = finishedBuild();
    store.parkTask(id, parkOf(store.getTask(id).ball));
    change(store, id);
    assert.equal(store.getTask(id).parked, false, what);
  }
});

test("a park on a ball without a since doesn't come back when the task returns to the same ball", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.setGate(task.id, "approval");
  assert.equal(store.getTask(task.id).ball.since, null);
  assert.equal(store.parkTask(task.id, parkOf(store.getTask(task.id).ball)).parked, true);
  store.moveTask(task.id, "test");
  store.moveTask(task.id, "build");
  store.setGate(task.id, "approval");
  assert.equal(store.getTask(task.id).parked, false);
});

test("a park lifts when a report replaces the turn's question report", () => {
  const { store, id } = finishedBuild();
  store.setOutcome("a1", { kind: "question", message: "Which one?" });
  store.parkTask(id, parkOf(store.getTask(id).ball));
  store.setOutcome("a1", { kind: "question", message: "Which one, A or B?" });
  assert.equal(store.getTask(id).parked, false);
});

test("a park lifts by itself when a deploy result comes in", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "deploy");
  const first = store.beginDeploy({ taskId: task.id, kind: "deploy", command: "./deploy.sh", env: [], deadline: 0, timeoutMinutes: 15, summary: "Deploy started" });
  store.finishDeploy(first, { state: "failed", exitCode: 1, outputTail: "boom", summary: "Deploy failed (exit 1)", detail: "boom\n" });
  assert.equal(store.parkTask(task.id, parkOf(store.getTask(task.id).ball)).parked, true);
  const second = store.beginDeploy({ taskId: task.id, kind: "deploy", command: "./deploy.sh", env: [], deadline: 0, timeoutMinutes: 15, summary: "Deploy started" });
  store.finishDeploy(second, { state: "succeeded", exitCode: 0, outputTail: "", summary: "Deployed", detail: "" });
  assert.equal(store.getTask(task.id).parked, false);
});

// --- suggested follow-ups ---

const idea = (title: string, trackId: string | null = null) => ({ title, description: `${title}: why it matters.`, trackId });

function reportingSetup() {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  return { store, task };
}

test("a report's suggested follow-ups are stored with it, open, from any task agent", () => {
  const { store, task } = reportingSetup();
  store.attachAgent({ taskId: task.id, agentId: "h1", stepId: "build", role: "hook", hook: "QA", title: "QA", state: "working" });
  store.attachAgent({ taskId: task.id, agentId: "x1", stepId: null, role: "adhoc", title: "Chat", state: "working" });
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports", "quick"), idea("Tidy logs")] });
  store.setOutcome("h1", { kind: "issues", message: "Found one.", suggestions: [idea("Fix flaky test")] });
  store.setOutcome("x1", { kind: "question", message: "Which?", suggestions: [idea("Rename the step")] });
  const stored = store.suggestions(task.id);
  assert.deepEqual(
    stored.map((s) => [s.agentId, s.title, s.description, s.trackId, s.state, s.filedTaskId, s.filedTaskKey, s.filedOpenable]),
    [
      ["a1", "Retry imports", "Retry imports: why it matters.", "quick", "open", null, null, false],
      ["a1", "Tidy logs", "Tidy logs: why it matters.", null, "open", null, null, false],
      ["h1", "Fix flaky test", "Fix flaky test: why it matters.", null, "open", null, null, false],
      ["x1", "Rename the step", "Rename the step: why it matters.", null, "open", null, null, false],
    ],
  );
  assert.equal(store.getTask(task.id).suggestedCount, 4);
  assert.equal(store.events(task.id)[2]!.summary, "Reported done: Built. (+2 suggested follow-ups)");
});

test("a reworded repeat of a suggestion in any state is skipped, and the check names the one it repeats", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry the playlist imports"), idea("Tidy the import logs"), idea("Rename the Build step")] });
  const [retry, tidy, rename] = store.suggestions(task.id);
  const filed = store.fileSuggestion(retry!.id).task;
  store.dismissSuggestion(tidy!.id);
  store.staleOutcome("a1");
  const check = store.setOutcome("a1", {
    kind: "done",
    message: "Again.",
    suggestions: [idea("Retry the playlist imports again"), idea("tidy the import logs"), idea("Rename the Build step now"), idea("Rate-limit the API")],
  });
  const after = store.suggestions(task.id);
  assert.deepEqual(check?.skipped.map((s) => [s.title, s.of.id, s.of.state, s.of.filedTaskKey]), [
    ["Retry the playlist imports again", retry!.id, "filed", filed.key],
    ["tidy the import logs", tidy!.id, "dismissed", null],
    ["Rename the Build step now", rename!.id, "open", null],
  ]);
  assert.deepEqual(check?.held, []);
  assert.deepEqual(after.map((s) => [s.title, s.state]), [
    ["Retry the playlist imports", "filed"],
    ["Tidy the import logs", "dismissed"],
    ["Rename the Build step", "open"],
    ["Rate-limit the API", "open"],
  ]);
  assert.deepEqual(check?.all, after);
  assert.equal(store.events(task.id).find((e) => e.kind === "outcome")!.summary, "Reported done: Again. (+1 suggested follow-up)");
  assert.equal(store.getTask(task.id).suggestedCount, 2, "only open ones count");
});

test("within one report, a repeat of an earlier item is skipped", () => {
  const { store, task } = reportingSetup();
  const check = store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports"), idea("retry  Imports"), idea("Tidy logs")] });
  assert.deepEqual(store.suggestions(task.id).map((s) => s.title), ["Retry imports", "Tidy logs"]);
  assert.deepEqual(check?.skipped.map((s) => [s.title, s.of.title]), [["retry  Imports", "Retry imports"]]);
});

test("a possible repeat is held, never stored, until the agent sends it again marked distinct in the same turn", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Mac link on welcome page")] });
  store.staleOutcome("a1");
  const check = store.setOutcome("a1", { kind: "question", message: "Which pager?", suggestions: [idea("Windows link on welcome page"), idea("Rate-limit the API")] });
  const [mac] = store.suggestions(task.id);
  assert.deepEqual(check?.held.map((s) => [s.title, s.of.id]), [["Windows link on welcome page", mac!.id]]);
  assert.deepEqual(store.suggestions(task.id).map((s) => s.title), ["Mac link on welcome page", "Rate-limit the API"]);
  assert.equal(store.getTask(task.id).suggestedCount, 2);
  assert.equal(store.events(task.id).find((e) => e.kind === "outcome")!.summary, "Reported question: Which pager? (+1 suggested follow-up)");

  const again = store.setOutcome("a1", { kind: "done", message: "Built again.", suggestions: [{ ...idea("Windows link on welcome page"), distinct: true }] });
  assert.deepEqual(again?.held, []);
  assert.deepEqual(store.suggestions(task.id).map((s) => s.title), ["Mac link on welcome page", "Rate-limit the API", "Windows link on welcome page"]);
  const reported = store.events(task.id).filter((e) => e.kind === "outcome");
  assert.deepEqual(reported.map((e) => e.summary), ["Reported done: Built again. (+2 suggested follow-ups)", "Reported done: Built. (+1 suggested follow-up)"]);
  assert.equal(store.previousOutcome(task.id), "Built again.");
});

test("distinct doesn't let a repeat through", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Tidy logs")] });
  const check = store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [{ ...idea("tidy logs"), distinct: true }] });
  assert.equal(check?.skipped.length, 1);
  assert.equal(store.suggestions(task.id).length, 1);
});

test("a report without suggested follow-ups has nothing to check", () => {
  const { store } = reportingSetup();
  assert.equal(store.setOutcome("a1", { kind: "done", message: "Built." }), null);
  assert.equal(store.setOutcome("nobody", { kind: "done", message: "Built.", suggestions: [idea("Tidy logs")] }), null);
});

test("a second report in the same turn replaces the first in the history and the timeline", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "question", message: "Which pager?", suggestions: [idea("Retry imports")] });
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Tidy logs")] });
  assert.deepEqual(store.doneOutcomes(task.id), { build: "Built." });
  assert.equal(store.previousOutcome(task.id), "Built.");
  const reported = store.events(task.id).filter((e) => e.kind === "outcome");
  assert.deepEqual(reported.map((e) => e.summary), ["Reported done: Built. (+2 suggested follow-ups)"]);
  assert.deepEqual(store.agent("a1")!.outcome, { kind: "done", message: "Built." });
  assert.deepEqual(store.suggestions(task.id).map((s) => s.title), ["Retry imports", "Tidy logs"], "the first report's suggestions stay");
});

test("re-sending a question report without its questions keeps the turn's questions", () => {
  const { store, task } = reportingSetup();
  const questions = [{ text: "Which platform?", recommended: null, options: [] }];
  store.setOutcome("a1", { kind: "question", message: "Links.", questions, suggestions: [idea("Mac link")] });
  store.setOutcome("a1", { kind: "question", message: "Links.", suggestions: [{ ...idea("Windows link"), distinct: true }] });
  assert.deepEqual(store.agent("a1")!.outcome, { kind: "question", message: "Links.", questions });
  const reported = store.events(task.id).filter((e) => e.kind === "outcome");
  assert.deepEqual(reported.map((e) => e.summary), ["Reported question: Which platform? (+2 suggested follow-ups)"]);
});

test("after a new turn starts, a report is added to the history and the timeline", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built." });
  store.staleOutcome("a1");
  store.setOutcome("a1", { kind: "done", message: "Built again." });
  const reported = store.events(task.id).filter((e) => e.kind === "outcome");
  assert.deepEqual(reported.map((e) => e.summary), ["Reported done: Built again.", "Reported done: Built."]);
  assert.equal(store.previousOutcome(task.id), "Built again.");
});

test("a turn reported before its event had a key gets a fresh event when the report is replaced", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "question", message: "Which pager?" });
  (store as unknown as { db: DatabaseSync }).db.exec("update events set dedupe_key = null where kind = 'outcome'");
  store.setOutcome("a1", { kind: "done", message: "Built." });
  const reported = store.events(task.id).filter((e) => e.kind === "outcome");
  assert.deepEqual(reported.map((e) => e.summary), ["Reported done: Built.", "Reported question: Which pager?"]);
  assert.equal(store.previousOutcome(task.id), "Built.");
});

test("dismissing only closes an open suggestion", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports")] });
  const [s] = store.suggestions(task.id);
  store.dismissSuggestion(s!.id);
  store.dismissSuggestion(s!.id);
  assert.equal(store.suggestions(task.id)[0]!.state, "dismissed");
  assert.throws(() => store.dismissSuggestion(9999), /No suggested follow-up/);
});

test("open suggestions are counted on Done and archived cards, and go when the task is deleted", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports"), idea("Tidy logs")] });
  store.setAgentState("a1", "finished");
  store.moveTask(task.id, "done");
  assert.equal(store.listCards().find((c) => c.id === task.id)!.suggestedCount, 2);
  store.archiveTask(task.id, "you");
  assert.equal(store.getTask(task.id).suggestedCount, 2);
  store.deleteTask(task.id);
  assert.deepEqual(store.suggestions(task.id), []);
});

test("filing a suggestion makes it a Backlog task in the same project, yours, linked both ways", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports", "quick")] });
  const [s] = store.suggestions(task.id);
  const { task: filed } = store.fileSuggestion(s!.id);
  assert.deepEqual([filed.key, filed.title, filed.description, filed.trackId, filed.stepId, filed.projectPath, filed.workspaceId], ["QUICK-2", "Retry imports", "Retry imports: why it matters.", "quick", "backlog", "/repo", null]);
  assert.deepEqual(filed.origin, { agentId: "a1", taskId: task.id, taskKey: "FEAT-1", title: "Playlist import" });
  assert.equal(store.versions(filed.id)[0]!.author, "you");
  assert.equal(store.events(filed.id)[0]!.summary, "Created from FEAT-1");
  assert.equal(store.events(task.id)[0]!.summary, "Filed QUICK-2 from a suggestion");
  assert.deepEqual(store.suggestions(task.id).map((x) => [x.state, x.filedTaskId, x.filedTaskKey, x.filedOpenable]), [["filed", filed.id, "QUICK-2", true]]);
  assert.equal(store.getTask(task.id).suggestedCount, 0);
});

test("filing a suggestion twice gives the same task", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports")] });
  const id = store.suggestions(task.id)[0]!.id;
  const first = store.fileSuggestion(id).task;
  assert.equal(store.fileSuggestion(id).task.id, first.id);
  assert.equal(store.listTasks().length, 2);
});

test("a suggestion whose track is gone is filed on the default track", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports", "retired")] });
  assert.equal(store.fileSuggestion(store.suggestions(task.id)[0]!.id).task.trackId, "feature");
});

test("reopening a dismissed suggestion makes it open again; an open or a filed one is left as it is", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports"), idea("Tidy the logs")] });
  const [first, second] = store.suggestions(task.id).map((s) => s.id);
  store.dismissSuggestion(first!);
  store.reopenSuggestion(first!);
  assert.equal(store.suggestions(task.id).find((s) => s.id === first)!.state, "open");
  assert.equal(store.fileSuggestion(first!).task.title, "Retry imports", "and can be filed again");
  store.reopenSuggestion(first!);
  assert.equal(store.suggestions(task.id).find((s) => s.id === first)!.state, "filed");
  store.reopenSuggestion(second!);
  assert.equal(store.suggestions(task.id).find((s) => s.id === second)!.state, "open");
  assert.throws(() => store.reopenSuggestion(9999), /No suggested follow-up/);
});

test("a dismissed suggestion can't be filed", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports")] });
  const id = store.suggestions(task.id)[0]!.id;
  store.dismissSuggestion(id);
  assert.throws(() => store.fileSuggestion(id), /Already dismissed/);
  assert.equal(store.suggestions(task.id)[0]!.state, "dismissed");
});

test("a suggestion that can't be filed stays open, and no task is created", () => {
  let tracksGone = false;
  const tracks = { list: () => (tracksGone ? [] : builtinTracks.list()), find: (id: string) => (tracksGone ? undefined : builtinTracks.find(id)) };
  const store = new Store(new DatabaseSync(":memory:"), tracks);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports")] });
  tracksGone = true;
  assert.throws(() => store.fileSuggestion(store.suggestions(task.id)[0]!.id));
  assert.equal(store.suggestions(task.id)[0]!.state, "open");
  assert.equal(store.listTasks().length, 1);
});

test("a filed suggestion whose task was deleted still says it was filed, unlinked; it works from archived tasks", () => {
  const { store, task } = reportingSetup();
  store.setOutcome("a1", { kind: "done", message: "Built.", suggestions: [idea("Retry imports")] });
  store.setAgentState("a1", "finished");
  store.archiveTask(task.id, "you");
  const { task: filed } = store.fileSuggestion(store.suggestions(task.id)[0]!.id);
  store.deleteTask(filed.id);
  assert.deepEqual(store.suggestions(task.id).map((x) => [x.state, x.filedTaskKey, x.filedOpenable]), [["filed", "FEAT-2", false]]);
});

test("a caller token's first binding wins, and an unknown or missing token names no one", () => {
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks);
  store.bindCallerToken("tok-1", "codex-1");
  store.bindCallerToken("tok-1", "intruder");
  assert.equal(store.callerAgent("tok-1"), "codex-1");
  assert.equal(store.callerAgent("tok-2"), null);
  assert.equal(store.callerAgent(null), null);
});

// --- An entry's own work, kept with its step's hooks (FEAT-365) ---

test("a wrap-up from before entry work reads with no pending work", () => {
  const db = new DatabaseSync(":memory:");
  const first = new Store(db, builtinTracks);
  const task = first.createTask({ title: "x", description: "", trackId: "feature", projectPath: "/r", projectName: "r" });
  const wrapup = first.beginWrapup(task.id, [{ kind: "archive-workspace" }], { state: "running" });
  db.exec("update wrapups set pending = null");

  const store = new Store(db, builtinTracks);
  assert.equal(store.currentWrapup(task.id)?.pending, null);
  assert.equal(store.takePending(wrapup.id), null);
});

test("takePending hands an entry's work out once, and never for a wrap-up that's no longer the task's current one", () => {
  const { store, task } = setup();
  store.moveTask(task.id, "build");
  const work = { rework: { via: "send-back" as const, from: "review", text: "Fix the pager" } };
  const wrapup = store.beginWrapup(task.id, [{ kind: "command", name: "Lint", command: "npm run lint", timeoutMinutes: 15 }], { state: "running" }, work);
  assert.deepEqual(store.currentWrapup(task.id)?.pending, work);
  assert.deepEqual(store.takePending(wrapup.id), work);
  assert.equal(store.takePending(wrapup.id), null, "a second taker finds nothing");

  const stale = store.beginWrapup(task.id, [{ kind: "command", name: "Lint", command: "npm run lint", timeoutMinutes: 15 }], { state: "running" }, {});
  store.beginWrapup(task.id, [{ kind: "command", name: "Lint", command: "npm run lint", timeoutMinutes: 15 }], { state: "running" }, {});
  assert.equal(store.takePending(stale.id), null, "a newer entry owns the task now");
});

test("events can leave long details out, flagged, for the timeline to fetch one when it's opened", () => {
  const { store } = setup();
  const task = store.createTask({ title: "Deploy it", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.note(task.id, "deploy", "Deployed", "x".repeat(11));
  store.note(task.id, "deploy", "Checked", "short");
  const [short, long] = store.events(task.id, 10);
  assert.equal(short!.detail, "short");
  assert.equal(short!.longDetail, undefined);
  assert.equal(long!.detail, null);
  assert.equal(long!.longDetail, true);
  assert.equal(store.eventDetail(long!.id), "x".repeat(11));
  assert.equal(store.events(task.id)[1]!.detail, "x".repeat(11), "without a limit, details stay inline");
});

test("a task's models write and read back, with a timeline line each; clearing the last stores nothing", () => {
  const { store, task } = setup();
  assert.equal(store.taskModels(task.id), null);
  store.setTaskModels(task.id, null, { provider: "claude", model: "opus" });
  assert.deepEqual(store.taskModels(task.id), { all: { provider: "claude", model: "opus" } });
  assert.equal(store.events(task.id)[0]!.summary, "All steps: claude/opus");
  store.setTaskModels(task.id, "review", { provider: "claude", model: "haiku", mode: "plan", effort: "high" });
  assert.deepEqual(store.taskModels(task.id), { all: { provider: "claude", model: "opus" }, steps: { review: { provider: "claude", model: "haiku", mode: "plan", effort: "high" } } });
  assert.equal(store.events(task.id)[0]!.summary, "Review: claude/haiku · plan · high");
  store.setTaskModels(task.id, "review", null);
  assert.equal(store.events(task.id)[0]!.summary, "Review: cleared");
  store.setTaskModels(task.id, null, {});
  assert.equal(store.events(task.id)[0]!.summary, "All steps: cleared");
  assert.equal(store.taskModels(task.id), null);
});

test("a task's models refuse a model without a provider, a step that isn't an agent step, and a Done or archived task", () => {
  const { store, task } = setup();
  assert.throws(() => store.setTaskModels(task.id, null, { model: "opus" }), /model only goes with provider/);
  assert.throws(() => store.setTaskModels(task.id, "run-tests", { provider: "claude" }), /isn't an agent step/);
  assert.throws(() => store.setTaskModels(task.id, "gone", { provider: "claude" }), /isn't an agent step/);
  store.archiveTask(task.id, "you");
  assert.throws(() => store.setTaskModels(task.id, null, { provider: "claude" }), /archived/);
  const done = store.createTask({ title: "Shipped", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(done.id, "done");
  assert.throws(() => store.setTaskModels(done.id, null, { provider: "claude" }), /Done/);
  assert.equal(store.taskModels(task.id), null);
});

test("a task created with step settings has them beside All steps, a timeline line each; a step that isn't an agent step of the track is refused", () => {
  const { store } = setup();
  const task = store.createTask({ title: "Mixed", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo", models: { provider: "claude" }, stepModels: { review: { provider: "codex" }, build: {} } });
  assert.deepEqual(store.taskModels(task.id), { all: { provider: "claude" }, steps: { review: { provider: "codex" } } });
  assert.ok(store.events(task.id).some((e) => e.summary === "Review: codex"));
  const before = store.listTasks().length;
  assert.throws(() => store.createTask({ title: "Bad", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo", stepModels: { nope: { provider: "claude" } } }), /nope isn't an agent step/);
  assert.throws(() => store.createTask({ title: "Bad", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo", stepModels: { review: { model: "opus" } } }), /model only goes with provider/);
  assert.equal(store.listTasks().length, before);
});

test("a task created with All steps settings has them, with the timeline line; one without a provider is refused before anything is created", () => {
  const { store } = setup();
  const task = store.createTask({ title: "Big one", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo", models: { provider: "claude", model: "opus" } });
  assert.deepEqual(store.taskModels(task.id), { all: { provider: "claude", model: "opus" } });
  assert.ok(store.events(task.id).some((e) => e.summary === "All steps: claude/opus"));
  const before = store.listTasks().length;
  assert.throws(() => store.createTask({ title: "Bad", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo", models: { model: "opus" } }), /model only goes with provider/);
  assert.equal(store.listTasks().length, before);
});

test("moving a task to another track keeps its All steps, clears its step settings and names them; a same-track move keeps them", () => {
  const { store, task } = setup();
  store.setTaskModels(task.id, null, { provider: "claude", model: "opus" });
  store.setTaskModels(task.id, "review", { provider: "claude", model: "haiku" });
  store.setTaskModels(task.id, "build", { provider: "claude" });
  store.moveTask(task.id, "plan");
  assert.equal(Object.keys(store.taskModels(task.id)!.steps!).length, 2, "a move within the track keeps them");
  store.moveTask(task.id, "build", "you", "quick");
  assert.deepEqual(store.taskModels(task.id), { all: { provider: "claude", model: "opus" } });
  assert.ok(store.events(task.id).some((e) => e.summary === "Cleared this task's models for Review, Build: they were set for the Feature track"));
  const bare = store.createTask({ title: "Plain", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(bare.id, "build", "you", "quick");
  assert.ok(!store.events(bare.id).some((e) => e.kind === "models"), "nothing set, no note");
});

test("a write drops step settings for steps the track no longer has", () => {
  const db = new DatabaseSync(":memory:");
  const store = new Store(db, builtinTracks);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  db.prepare("update tasks set models = ? where id = ?").run(JSON.stringify({ steps: { review: { provider: "claude" }, gone: { provider: "codex" } } }), task.id);
  store.setTaskModels(task.id, null, { provider: "claude" });
  assert.deepEqual(store.taskModels(task.id), { all: { provider: "claude" }, steps: { review: { provider: "claude" } } });
});
