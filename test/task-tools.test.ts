import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Attachments } from "../server/attachments.ts";
import type { OriginPaseo } from "../server/origin.ts";
import { Store } from "../server/store.ts";
import { taskToolHandlers } from "../server/task-tools.ts";
import { Workflow } from "../server/workflow.ts";
import { BUILTIN_PROMPTED_TRACKS, builtinPromptedTracks as builtinTracks } from "./fixtures/templates.ts";
import { BACKLOG, DONE, trackSource, type PromptedTrack, type TrackSource } from "../shared/tracks.ts";
import { fakeGateway } from "./fakes.ts";
import type { AdoptablePr } from "../server/github.ts";

function fakePaseo(agents: Record<string, { title: string | null; cwd: string; parentAgentId?: string | null; labels?: Record<string, string> }>): OriginPaseo {
  return {
    agents: { ref: (id) => ({ refresh: async () => (agents[id] ? { agent: agents[id]! } : null) }) },
    workspaces: { ref: () => ({ refresh: async () => null }) },
    projects: { list: async () => ({ projects: [{ projectRootPath: "/repo", projectDisplayName: "repo" }, { projectRootPath: "/other", projectDisplayName: "other" }] }) },
  };
}

/** A create_task that filed a task, as a session the developer drives gets. */
function filedTask<T extends object>(result: T): Exclude<T, { suggested: unknown }> {
  assert.ok(!("suggested" in result), "filed, not suggested");
  return result as Exclude<T, { suggested: unknown }>;
}

/** The built-in tracks and one that opens with a human step, so it has no first step to start. */
const tracksWithDecideFirst = trackSource<PromptedTrack>([
  ...BUILTIN_PROMPTED_TRACKS,
  { id: "decide", name: "Decide first", description: "", workspace: "main", steps: [BACKLOG, { id: "decide", name: "Decide", exit: "approve", agent: false }, DONE] },
]);

function setup(tracks: TrackSource<PromptedTrack> = builtinTracks) {
  const dir = mkdtempSync(join(tmpdir(), "wt-tools-"));
  const store = new Store(new DatabaseSync(":memory:"), tracks);
  const attachments = new Attachments(dir, store);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(task.id, "build");
  const workspace = mkdtempSync(join(tmpdir(), "wt-tools-ws-"));
  store.bindWorkspace(task.id, "w1", workspace);
  store.attachAgent({ taskId: task.id, agentId: "build", stepId: "build", role: "step", title: "Build", state: "working" });
  const paseo = fakePaseo({
    s1: { title: "Debug imports", cwd: "/repo" },
    build: { title: "FEAT-1 · Playlist import · Build", cwd: workspace },
    helper: { title: "Helper", cwd: "/repo", parentAgentId: "s1" },
    buildHelper: { title: "Build helper", cwd: workspace, labels: { "paseo.parent-agent-id": "build" } },
    nested: { title: "Nested helper", cwd: workspace, parentAgentId: "buildHelper" },
    labelled: { title: "FEAT-1 · Build", cwd: workspace, labels: { "multitrack.task": task.id } },
    orphan: { title: "Orphan", cwd: "/repo", parentAgentId: "gone" },
  });
  const workflow = new Workflow(store, tracks);
  const { gateway, created, fetched } = fakeGateway();
  /** What GitHub says about each PR a task may adopt (an Error: it can't be adopted), and the lookups so far. */
  const adoptable = new Map<number, AdoptablePr | Error>([[205, { number: 205, url: "https://github.com/o/r/pull/205", branch: "dependabot/npm_and_yarn/vite-6.1.0", base: "main", author: "app/dependabot" }]]);
  const adoptLookups: { projectPath: string; number: number }[] = [];
  const handlers = taskToolHandlers({
    store,
    tracks,
    attachments,
    paseo: () => paseo,
    adoptablePr: async (projectPath, number) => {
      adoptLookups.push({ projectPath, number });
      const pr = adoptable.get(number);
      if (!pr) throw new Error(`No PR #${number} in this project's repository`);
      if (pr instanceof Error) throw pr;
      return pr;
    },
    startFirstStep: (taskId, opts) => workflow.startFirstStep(gateway, taskId, opts),
    leads: () => ({}),
    closeResearch: async () => { throw new Error("unused"); },
    reportOutcome: () => null,
    log: () => {},
  });
  return { store, attachments, task, workspace, handlers, gateway, created, fetched, adoptable, adoptLookups };
}

test("a task agent's update_task without a key edits its own task, with attachment paths kept as references", async () => {
  const { store, attachments, task, workspace, handlers } = setup();
  writeFileSync(join(workspace, "shot.png"), "png");
  await handlers.attachFile("build", { path: "shot.png" });
  const path = attachments.files(task.id)[0]!.path;
  await handlers.updateTask("build", { title: "Playlist sync", description: `See ![shot](${path})`, version: 1 });
  const updated = store.getTask(task.id);
  assert.equal(updated.title, "Playlist sync");
  assert.equal(updated.description, "See ![shot](attachment:shot.png)");
  assert.equal(store.versions(task.id)[0]!.author, "Build agent");
  assert.deepEqual(store.events(task.id)[0]!.link, { kind: "agent", id: "build", openable: true });
});

test("another agent edits a task by its key, named by its session in History and linked on the timeline", async () => {
  const { store, task, handlers } = setup();
  const updated = await handlers.updateTask("s1", { task: task.key, title: "Playlist sync" });
  assert.deepEqual(updated, { key: task.key, title: "Playlist sync", version: 2 });
  assert.equal(store.versions(task.id)[0]!.author, "session “Debug imports”");
  const renamed = store.events(task.id)[0]!;
  assert.equal(renamed.summary, "Renamed by session “Debug imports” to “Playlist sync”");
  assert.deepEqual(renamed.link, { kind: "agent", id: "s1", openable: true });
});

test("another agent must name the task, and an unknown key says what a key looks like", async () => {
  const { handlers } = setup();
  await assert.rejects(handlers.updateTask("s1", { title: "x" }), { message: "Pass `task`, the task key (e.g. FEAT-12)." });
  await assert.rejects(handlers.updateTask("s1", { task: "FEAT-99", title: "x" }), /^Error: No task FEAT-99 on the board\. A task key looks like FEAT-12/);
});

test("a task agent edits another task by its key under its own name, mapping that task's attachment paths", async () => {
  const { store, attachments, handlers } = setup();
  const other = store.createTask({ title: "Search", description: "", trackId: "bugfix", projectPath: "/repo", projectName: "repo" });
  const dir = mkdtempSync(join(tmpdir(), "wt-tools-other-"));
  writeFileSync(join(dir, "log.txt"), "log");
  attachments.attachFromWorkspace(other.id, dir, "log.txt", { by: { label: "x", agentId: "x" } });
  await handlers.updateTask("build", { task: other.key, description: `See ${attachments.files(other.id)[0]!.path}`, version: 1 });
  assert.equal(store.getTask(other.id).description, "See attachment:log.txt");
  assert.equal(store.versions(other.id)[0]!.author, "Build agent");
});

test("a developer's edit made after an agent read the card survives the agent's edit written on the older version", async () => {
  const { store, task, handlers } = setup();
  assert.equal(handlers.getTask(task.key)!.version, 1);
  store.updateTask(task.id, { description: "The developer's text" });
  await assert.rejects(
    handlers.updateTask("build", { description: "The agent's text", version: 1 }),
    { message: "The card is at version 2 now: call get_task, merge your change into the current text, and send it with version 2." },
  );
  assert.equal(store.getTask(task.id).description, "The developer's text");
  assert.equal(store.versions(task.id).length, 2);
});

test("a description edit needs the definition version and some text, and changes nothing without them", async () => {
  const { store, task, handlers } = setup();
  await assert.rejects(handlers.updateTask("build", { description: "New" }), /Pass `version`.*call get_task.*version 1/);
  await assert.rejects(handlers.updateTask("build", { description: "  ", version: 1 }), /blank/);
  assert.equal(store.getTask(task.id).description, "");
  assert.equal(store.versions(task.id).length, 1);
});

test("a description edit on the current version lands and answers with the new version; a title-only edit needs none", async () => {
  const { store, task, handlers } = setup();
  assert.deepEqual(await handlers.updateTask("build", { description: "Parse files", version: 1 }), { key: task.key, title: "Playlist import", version: 2 });
  assert.equal(store.getTask(task.id).description, "Parse files");
  assert.deepEqual(await handlers.updateTask("build", { title: "Playlist sync" }), { key: task.key, title: "Playlist sync", version: 3 });
});

test("a Done task can't be edited", async () => {
  const { store, task, handlers } = setup();
  store.moveTask(task.id, "done");
  await assert.rejects(handlers.updateTask("s1", { task: task.key, title: "x" }), /is Done: a Done card is the record of what was delivered/);
  assert.equal(store.getTask(task.id).title, "Playlist import");
});

test("any agent archives a task by its key, Done included, named and linked on the timeline", async () => {
  const { store, handlers } = setup();
  const shipped = store.createTask({ title: "Shipped", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(shipped.id, "done");
  assert.deepEqual(await handlers.archiveTask("s1", shipped.key), { key: shipped.key, title: "Shipped", already: false });
  const event = store.events(shipped.id)[0]!;
  assert.equal(event.summary, "Archived by session “Debug imports”");
  assert.deepEqual(event.link, { kind: "agent", id: "s1", openable: true });
  assert.equal((await handlers.archiveTask("s1", shipped.key)).already, true);
});

test("archiving a task with a session working is refused, telling the agent to wait or ask", async () => {
  const { store, task, handlers } = setup();
  await assert.rejects(handlers.archiveTask("s1", task.key), /has a session working\. Wait for it to finish, then archive it\. If it can't wait, ask the developer\./);
  assert.equal(store.getTask(task.id).archivedAt, null);
});

test("an archived task can't be edited, and get_task says it's archived", async () => {
  const { store, task, handlers } = setup();
  store.setAgentState("build", "finished");
  store.archiveTask(task.id, "you");
  await assert.rejects(handlers.updateTask("s1", { task: task.key, title: "x" }), /is archived\. Unarchive it first; only the developer can\./);
  await assert.rejects(handlers.updateTask("build", { title: "x" }), /is archived/);
  assert.ok(handlers.getTask(task.key)?.archivedAt);
});

test("a task moved to Done while the caller is being looked up isn't edited", async () => {
  const { store, task, attachments } = setup();
  const base = fakePaseo({ s1: { title: "Debug imports", cwd: "/repo" } });
  const paseo: OriginPaseo = {
    ...base,
    agents: { ref: (id) => ({ refresh: async () => { store.moveTask(task.id, "done"); return base.agents.ref(id).refresh(); } }) },
  };
  const handlers = taskToolHandlers({ store, tracks: builtinTracks, attachments, paseo: () => paseo, adoptablePr: async () => { throw new Error("unused"); }, startFirstStep: async () => { throw new Error("unused"); }, leads: () => ({}), closeResearch: async () => { throw new Error("unused"); }, reportOutcome: () => null, log: () => {} });
  await assert.rejects(handlers.updateTask("s1", { task: task.key, title: "x" }), /is Done/);
  assert.equal(store.getTask(task.id).title, "Playlist import");
});

test("a session you're driving can file a task and start its first step, with the prompt added", async () => {
  const { store, handlers, created } = setup();
  const filed = filedTask(await handlers.createTask("s1", { title: "Fix login", description: "It loops", track: "quick", start: true, prompt: "Keep it small" }));
  assert.deepEqual(filed.start, { status: "started", stepName: "Build" });
  assert.equal(store.getTask(filed.id).stepId, "build");
  assert.ok(created[0]!.prompt.includes(`# ${filed.key} Fix login`));
  assert.ok(created[0]!.prompt.includes("Keep it small"));
  const summaries = store.events(filed.id).map((e) => e.summary).reverse();
  assert.equal(summaries[0], "Created from “Debug imports”");
  assert.equal(summaries[1], "Started by “Debug imports” at your request");
  assert.deepEqual(store.events(filed.id).find((e) => e.summary.startsWith("Started by"))!.link, { kind: "agent", id: "s1", openable: true });
});

test("a subagent of a session you drive asked to start a task only files it in Backlog, and is told why", async () => {
  const { store, handlers, created } = setup();
  const filed = await handlers.createTask("helper", { title: "Fix login", description: "It loops", track: "quick", start: true });
  assert.ok(!("suggested" in filed));
  assert.equal(filed.start?.status, "refused");
  assert.match(filed.start?.message ?? "", /Only a session you're driving can start work/);
  assert.equal(store.getTask(filed.id).stepId, "backlog");
  assert.equal(created.length, 0);
});

test("a step agent's create_task files no task: it adds a suggested follow-up on its own task at once", async () => {
  const { store, task, handlers } = setup();
  const before = store.listTasks().length;
  const result = await handlers.createTask("build", { title: "Rate-limit retries", description: "Imports retry forever.", track: "quick" });
  assert.ok("suggested" in result);
  assert.equal(result.suggested.taskKey, task.key);
  assert.deepEqual(result.suggested.check.skipped, []);
  assert.deepEqual(store.listTasks().length, before);
  assert.deepEqual(store.suggestions(task.id).map((s) => [s.title, s.description, s.trackId, s.state, s.agentId]), [["Rate-limit retries", "Imports retry forever.", "quick", "open", "build"]]);
  assert.equal(store.agent("build")!.outcome, null, "before any report");
  assert.ok(store.events(task.id).some((e) => e.summary === "Build agent suggested “Rate-limit retries”"));
});

test("a hook agent's create_task becomes a suggestion on its task too", async () => {
  const { store, task, handlers } = setup();
  store.attachAgent({ taskId: task.id, agentId: "qa", stepId: "build", role: "hook", hook: "QA", title: "QA", state: "working" });
  const result = await handlers.createTask("qa", { title: "Tidy logs", description: "Why." });
  assert.ok("suggested" in result);
  assert.deepEqual(store.suggestions(task.id).map((s) => s.title), ["Tidy logs"]);
});

test("a subagent of a step agent, at any depth, and an untracked session with the tracker's label suggest on that task", async () => {
  const { store, task, handlers } = setup();
  for (const [agentId, title] of [["buildHelper", "Tidy logs"], ["nested", "Rename the importer"], ["labelled", "Cache the playlists"]] as const) {
    const result = await handlers.createTask(agentId, { title, description: "Why." });
    assert.ok("suggested" in result, agentId);
    assert.equal(result.suggested.taskKey, task.key);
  }
  assert.deepEqual(store.suggestions(task.id).map((s) => s.title), ["Tidy logs", "Rename the importer", "Cache the playlists"]);
});

test("an unattended agent's suggestion gets the report's repeat check: a repeat is skipped and a possible repeat held", async () => {
  const { store, task, handlers } = setup();
  await handlers.createTask("build", { title: "Retry playlist imports on rate limits", description: "Why." });
  const repeat = await handlers.createTask("build", { title: "Retry playlist imports on rate limits!", description: "Why." });
  assert.ok("suggested" in repeat);
  assert.equal(repeat.suggested.check.skipped[0]?.of.title, "Retry playlist imports on rate limits");
  const possible = await handlers.createTask("build", { title: "Retry imports on limits", description: "Why." });
  assert.ok("suggested" in possible);
  assert.equal(possible.suggested.check.held[0]?.of.title, "Retry playlist imports on rate limits");
  assert.equal(store.suggestions(task.id).length, 1);
  // Its parent chain may be untracked, so report_outcome isn't open to it: create_task takes the confirmation itself.
  const confirmed = await handlers.createTask("build", { title: "Retry imports on limits", description: "Why.", distinct: true });
  assert.ok("suggested" in confirmed);
  assert.deepEqual(confirmed.suggested.check.held, []);
  assert.deepEqual(store.suggestions(task.id).map((s) => s.title), ["Retry playlist imports on rate limits", "Retry imports on limits"]);
});

test("an unattended agent's create_task with start or a PR is refused, and nothing is filed, suggested or looked up", async () => {
  const { store, task, handlers, adoptLookups } = setup();
  const before = store.listTasks().length;
  await assert.rejects(handlers.createTask("build", { title: "Fix login", description: "It loops", start: true }), /a suggestion carries no start/);
  await assert.rejects(handlers.createTask("build", { title: "Bump", description: "Bump", track: "quick", pr: 205 }), /a suggestion carries no PR/);
  assert.equal(store.listTasks().length, before);
  assert.deepEqual(store.suggestions(task.id), []);
  assert.deepEqual(adoptLookups, []);
});

test("an unattended agent's create_task naming another project is refused, and its own project is accepted", async () => {
  const { store, task, handlers } = setup();
  await assert.rejects(handlers.createTask("build", { title: "Fix login", description: "It loops", project: "other" }), /a suggestion is filed on your task's project, repo: leave `project` out/);
  assert.deepEqual(store.suggestions(task.id), []);
  const own = await handlers.createTask("build", { title: "Fix login", description: "It loops", project: "/repo" });
  assert.ok("suggested" in own);
  assert.deepEqual(store.suggestions(task.id).map((s) => s.title), ["Fix login"]);
});

test("a subagent whose parent Paseo can't describe can't file a task", async () => {
  const { store, handlers } = setup();
  const before = store.listTasks().length;
  await assert.rejects(handlers.createTask("orphan", { title: "Tidy logs", description: "Why." }), /can't tell whether the session that started you is one the developer drives/);
  assert.equal(store.listTasks().length, before);
});

test("an ad-hoc session in a task's workspace can start the task it files, which keeps that task as its origin", async () => {
  const { store, task, handlers, created } = setup();
  store.attachAgent({ taskId: task.id, agentId: "s1", stepId: null, role: "adhoc", title: "Debug imports", state: "working" });
  const filed = filedTask(await handlers.createTask("s1", { title: "Fix login", description: "It loops", track: "quick", start: true }));
  assert.equal(filed.start?.status, "started");
  assert.equal(created.length, 1);
  assert.equal(store.events(filed.id).at(-1)!.summary, `Created from ${task.key}`);
});

test("a start that fails still files the task and says why", async () => {
  const { store, handlers, gateway } = setup();
  gateway.createAgent = async () => {
    throw new Error("provider offline");
  };
  const filed = filedTask(await handlers.createTask("s1", { title: "Fix login", description: "It loops", track: "quick", start: true }));
  assert.deepEqual(filed.start, { status: "failed", stepName: "Build", message: "provider offline" });
  assert.ok(store.hasTask(filed.id));
});

test("a start that throws for any reason other than a refusal is reported as failed, with the task left in Backlog", async () => {
  const { store, attachments } = setup();
  const paseo = fakePaseo({ s1: { title: "Debug imports", cwd: "/repo" } });
  const handlers = taskToolHandlers({ store, tracks: builtinTracks, attachments, paseo: () => paseo, adoptablePr: async () => { throw new Error("unused"); }, startFirstStep: async () => { throw new Error("Paseo unreachable"); }, leads: () => ({}), closeResearch: async () => { throw new Error("unused"); }, reportOutcome: () => null, log: () => {} });
  const filed = filedTask(await handlers.createTask("s1", { title: "Fix login", description: "It loops", track: "quick", start: true }));
  assert.deepEqual(filed.start, { status: "failed", stepName: "Build", message: "Paseo unreachable" });
  assert.equal(store.getTask(filed.id).stepId, "backlog");
});

test("start_task starts a Backlog task's first step at a driven session's request, leaving its origin alone", async () => {
  const { store, handlers, created } = setup();
  const backlog = store.createTask({ title: "Fix login", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  const started = await handlers.startTask("s1", { task: backlog.key, prompt: "Keep it small" });
  assert.deepEqual(started, { key: backlog.key, title: "Fix login", stepName: "Build", error: null, waiting: null });
  assert.ok(created[0]!.prompt.includes("Keep it small"));
  assert.equal(store.getTask(backlog.id).origin, null);
  const summaries = store.events(backlog.id).map((e) => e.summary);
  assert.equal(summaries.filter((s) => s.startsWith("Started by") || s.startsWith("Created from")).join(), "Started by “Debug imports” at your request");
});

test("start_task changes nothing on a task past Backlog, or for an agent you aren't driving", async () => {
  const { store, task, handlers, created } = setup();
  await assert.rejects(handlers.startTask("s1", { task: task.key }), { message: `${task.key} is in Build, not Backlog; nothing changed.` });
  const backlog = store.createTask({ title: "Fix login", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  const before = store.events(backlog.id).length;
  await assert.rejects(handlers.startTask("build", { task: backlog.key }), /Only a session you're driving can start work/);
  await assert.rejects(handlers.startTask("s1", { task: "QUICK-99" }), /No task QUICK-99 on the board/);
  assert.equal(store.events(backlog.id).length, before);
  assert.equal(created.length, 0);
});

test("asked to start a task whose track opens with a human step, a session still files it and is told why", async () => {
  const { store, handlers, created } = setup(tracksWithDecideFirst);
  const filed = filedTask(await handlers.createTask("s1", { title: "Pick a host", description: "Compare two", track: "decide", start: true }));
  assert.deepEqual(filed.start, { status: "refused", message: "Decide first's first step, Decide, has no agent." });
  assert.equal(store.getTask(filed.id).stepId, "backlog");
  assert.equal(created.length, 0);
});

test("an ad-hoc session's create_task files a follow-up of its task; another session's keeps its session origin", async () => {
  const { store, task, handlers } = setup();
  store.attachAgent({ taskId: task.id, agentId: "s1", stepId: null, role: "adhoc", title: "Debug imports", state: "working" });
  const followUp = await handlers.createTask("s1", { title: "Rate-limit retries", description: "Why" });
  assert.ok(!("suggested" in followUp));
  assert.equal(store.getTask(followUp.id).origin?.taskKey, task.key);
  assert.equal(store.events(followUp.id)[0]!.summary, `Created from ${task.key}`);
  const other = setup();
  const fromSession = await other.handlers.createTask("s1", { title: "Tidy logs", description: "Why" });
  assert.ok(!("suggested" in fromSession));
  assert.deepEqual(other.store.getTask(fromSession.id).origin, { agentId: "s1", taskId: null, taskKey: null, title: "Debug imports" });
});

test("get_task carries the origin's key and the suggested follow-ups in every state", async () => {
  const { store, task, handlers } = setup();
  store.setOutcome("build", {
    kind: "done",
    message: "Built.",
    suggestions: [
      { title: "Tidy logs", description: "Why", trackId: "quick" },
      { title: "Rename the step", description: "Why", trackId: null },
      { title: "Rate-limit retries", description: "Why", trackId: null },
    ],
  });
  const [tidy, rename, retries] = store.suggestions(task.id);
  store.dismissSuggestion(rename!.id);
  const filed = store.fileSuggestion(retries!.id).task;
  store.attachAgent({ taskId: task.id, agentId: "s1", stepId: null, role: "adhoc", title: "Debug imports", state: "working" });
  const followUp = await handlers.createTask("s1", { title: "Retry", description: "Why" });
  assert.ok(!("suggested" in followUp));
  assert.deepEqual(handlers.getTask(task.key)?.suggestions, [
    { id: tidy!.id, title: "Tidy logs", state: "open", filedTaskKey: null, trackName: "Quick fix" },
    { id: rename!.id, title: "Rename the step", state: "dismissed", filedTaskKey: null, trackName: null },
    { id: retries!.id, title: "Rate-limit retries", state: "filed", filedTaskKey: filed.key, trackName: null },
  ]);
  assert.equal(handlers.getTask(followUp.key)?.originKey, task.key);
});

test("Create and start into a step whose hooks run first reports waiting: its agent starts after them", async () => {
  const quick = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "quick")!;
  const hooked = trackSource<PromptedTrack>([{ ...quick, steps: quick.steps.map((c) => (c.id === "build" ? { ...c, before: [{ kind: "agent" as const, name: "Look", prompt: "Look" }] } : c)) }, ...BUILTIN_PROMPTED_TRACKS.filter((t) => t.id !== "quick")]);
  const { store, handlers } = setup(hooked);
  const filed = filedTask(await handlers.createTask("s1", { title: "Fix login", description: "It loops", track: "quick", start: true }));
  assert.deepEqual(filed.start, { status: "waiting", stepName: "Build", message: "Build's hooks are running; its agent starts after them" });
  assert.equal(store.getTask(filed.id).stepId, "build");
  const again = store.createTask({ title: "Retry", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  const started = await handlers.startTask("s1", { task: again.key });
  assert.deepEqual([started.stepName, started.error, started.waiting], ["Build", null, "Build's hooks are running; its agent starts after them"]);
});

// --- Adopted PR: create_task with `pr` ---

test("create_task with a PR files a task holding that PR, its base and its branch, with the PR shown before any step runs", async () => {
  const { store, handlers, adoptLookups } = setup();
  const filed = filedTask(await handlers.createTask("s1", { title: "Bump vite to 6.1.0", description: "https://github.com/o/r/pull/205", track: "quick", pr: 205 }));
  const task = store.getTask(filed.id);
  assert.deepEqual(task.pr, { number: 205, url: "https://github.com/o/r/pull/205", state: "open" });
  assert.equal(task.stepId, "backlog");
  assert.equal(store.baseBranch(task.id), "main");
  assert.equal(store.adoptedBranch(task.id), "dependabot/npm_and_yarn/vite-6.1.0");
  assert.deepEqual(adoptLookups, [{ projectPath: "/repo", number: 205 }]);
  assert.ok(store.events(task.id).some((e) => e.summary === "Adopted PR #205"));
});

test("an adopted task started from create_task starts its first agent in a worktree on the PR's branch, fetched first", async () => {
  const { store, handlers, created, fetched } = setup();
  const filed = filedTask(await handlers.createTask("s1", { title: "Bump vite to 6.1.0", description: "Bump", track: "quick", pr: 205, start: true }));
  assert.deepEqual(filed.start, { status: "started", stepName: "Build" });
  assert.equal(created[0]!.checkoutBranch, "dependabot/npm_and_yarn/vite-6.1.0");
  assert.deepEqual(fetched, [{ projectPath: "/repo", branch: "dependabot/npm_and_yarn/vite-6.1.0" }]);
  assert.ok(!store.events(filed.id).some((e) => e.summary.startsWith("Workspace re-created")), "an adopted branch isn't a re-created workspace");
});

test("create_task refuses a PR it can't adopt, and a main-checkout track, filing nothing", async () => {
  const { store, handlers, adoptable } = setup();
  const before = store.listTasks().length;
  adoptable.set(206, new Error("PR #206 is a draft"));
  await assert.rejects(handlers.createTask("s1", { title: "Bump", description: "Bump", track: "quick", pr: 206 }), /PR #206 is a draft/);
  await assert.rejects(handlers.createTask("s1", { title: "Bump", description: "Bump", track: "quick", pr: 999 }), /No PR #999 in this project's repository/);
  await assert.rejects(handlers.createTask("s1", { title: "Bump", description: "Bump", track: "research", pr: 205 }), /Research works in the project's main checkout, so its tasks can't adopt a PR/);
  assert.equal(store.listTasks().length, before);
});

test("create_task refuses a PR a task not in Done already holds, and allows it once that task is Done", async () => {
  const { store, handlers } = setup();
  const first = filedTask(await handlers.createTask("s1", { title: "Bump vite", description: "Bump", track: "quick", pr: 205 }));
  await assert.rejects(handlers.createTask("s1", { title: "Bump vite again", description: "Bump", track: "quick", pr: 205 }), new RegExp(`${first.key} already holds PR #205`));
  store.moveTask(first.id, DONE.id);
  const second = filedTask(await handlers.createTask("s1", { title: "Bump vite again", description: "Bump", track: "quick", pr: 205 }));
  assert.equal(store.getTask(second.id).pr?.number, 205);
});

/** The built-in tracks and one that merges on its own, only Dependabot's PRs. */
const tracksWithDeps = trackSource<PromptedTrack>([
  ...BUILTIN_PROMPTED_TRACKS,
  { id: "deps", name: "Deps", description: "", workspace: "worktree", merges: { authors: ["App/Dependabot"] }, steps: [BACKLOG, { id: "judge", name: "Judge", exit: "auto", agent: true, prompt: "Judge" }, DONE] },
]);

test("create_task adopts a PR onto a track that merges on its own only when its author is on the track's list, matched whatever the case", async () => {
  const { store, handlers, adoptable } = setup(tracksWithDeps);
  adoptable.set(206, { number: 206, url: "https://github.com/o/r/pull/206", branch: "octo/patch", base: "main", author: "octocat" });
  const before = store.listTasks().length;
  await assert.rejects(handlers.createTask("s1", { title: "Patch", description: "Patch", track: "deps", pr: 206 }), /PR #206 is by octocat, and Deps merges only PRs by App\/Dependabot/);
  assert.equal(store.listTasks().length, before);
  const filed = filedTask(await handlers.createTask("s1", { title: "Bump vite", description: "Bump", track: "deps", pr: 205 }));
  assert.equal(store.getTask(filed.id).pr?.number, 205);
  // A track that doesn't merge takes anyone's PR.
  await handlers.createTask("s1", { title: "Patch", description: "Patch", track: "quick", pr: 206 });
});

test("a track that merges on its own holds only tasks created for a PR: without one, create_task and task.create are refused and nothing is filed", async () => {
  const { store, handlers } = setup(tracksWithDeps);
  const before = store.listTasks().length;
  const refusal = /Deps merges PRs on its own, so its tasks come only from PRs it adopts/;
  await assert.rejects(handlers.createTask("s1", { title: "Bump", description: "Bump", track: "deps" }), refusal);
  // task.create, the board's New task, files through the same store call.
  assert.throws(() => store.createTask({ title: "Bump", description: "", trackId: "deps", projectPath: "/repo", projectName: "repo" }), refusal);
  assert.equal(store.listTasks().length, before);
  await handlers.createTask("s1", { title: "Bump vite", description: "Bump", track: "deps", pr: 205 });
});
