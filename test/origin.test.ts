import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../server/store.ts";
import { callerLabel, callerProject, drivenSession, resolveCaller, type OriginPaseo } from "../server/origin.ts";
import { builtinTracks } from "./fixtures/templates.ts";

const PROJECTS = [
  { projectRootPath: "/Users/me/app", projectDisplayName: "app" },
  { projectRootPath: "/Users/me/app/packages/web", projectDisplayName: "web" },
  { projectRootPath: "/Users/me/docs", projectDisplayName: "Docs" },
];

type FakeAgent = { title: string | null; cwd: string; workspaceId?: string; parentAgentId?: string | null; labels?: Record<string, string> };

function fakePaseo(agents: Record<string, FakeAgent>, workspaces: Record<string, string> = {}): OriginPaseo {
  return {
    agents: { ref: (id) => ({ refresh: async () => (agents[id] ? { agent: agents[id]! } : null) }) },
    workspaces: { ref: (id) => ({ refresh: async () => (workspaces[id] ? { projectRootPath: workspaces[id]! } : null) }) },
    projects: { list: async () => ({ projects: PROJECTS }) },
  };
}

function setup() {
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/Users/me/app", projectName: "app" });
  store.attachAgent({ taskId: task.id, agentId: "build", stepId: "build", role: "step", title: "Build", state: "working" });
  return { store, task };
}

test("a task agent files into its task's project, from its task", async () => {
  const { store, task } = setup();
  const caller = await resolveCaller({ store, paseo: null, agentId: "build" });
  assert.deepEqual(caller, { projectPath: "/Users/me/app", projectName: "app", origin: { via: "agent", agentId: "build", taskId: task.id, title: "Playlist import" } });
});

test("a session in a worktree files into the worktree's repo", async () => {
  const { store } = setup();
  const paseo = fakePaseo({ s1: { title: "Debug imports", cwd: "/Users/me/.paseo/worktrees/x/fix", workspaceId: "w1" } }, { w1: "/Users/me/app" });
  const caller = await resolveCaller({ store, paseo, agentId: "s1" });
  assert.equal(caller.projectPath, "/Users/me/app");
  assert.deepEqual(caller.origin, { via: "agent", agentId: "s1", taskId: null, title: "Debug imports" });
});

test("without a workspace, the deepest project containing the cwd wins", async () => {
  const { store } = setup();
  const paseo = fakePaseo({ s1: { title: null, cwd: "/Users/me/app/packages/web/src" } });
  const caller = await resolveCaller({ store, paseo, agentId: "s1" });
  assert.equal(caller.projectPath, "/Users/me/app/packages/web");
  assert.equal(caller.projectName, "web");
  assert.equal(caller.origin.title, "session s1");
});

test("an explicit project can be a root path or a name", async () => {
  const { store } = setup();
  const paseo = fakePaseo({ s1: { title: "x", cwd: "/Users/me/app" } });
  assert.equal((await resolveCaller({ store, paseo, agentId: "s1", project: "/Users/me/docs/" })).projectPath, "/Users/me/docs");
  assert.equal((await resolveCaller({ store, paseo, agentId: "build", project: "docs" })).projectPath, "/Users/me/docs");
});

test("an unknown project is an error listing the known ones", async () => {
  const { store } = setup();
  const paseo = fakePaseo({});
  await assert.rejects(resolveCaller({ store, paseo, agentId: "s1", project: "/nope" }), /Unknown project "\/nope".*Docs \(\/Users\/me\/docs\)/);
});

test("a session no project contains must pass one", async () => {
  const { store } = setup();
  const paseo = fakePaseo({ s1: { title: "x", cwd: "/tmp/scratch" } });
  await assert.rejects(resolveCaller({ store, paseo, agentId: "s1" }), /pass `project` \(one of: app/);
  await assert.rejects(resolveCaller({ store, paseo: null, agentId: "s1" }), /pass `project`/);
  const caller = await resolveCaller({ store, paseo: null, agentId: "s1", project: "/Users/me/docs" });
  assert.equal(caller.origin.title, "session s1");
});

test("before Paseo is reachable, projects on the board stand in for Paseo's", async () => {
  const { store } = setup();
  assert.equal((await resolveCaller({ store, paseo: null, agentId: "s1", project: "App" })).projectPath, "/Users/me/app");
  await assert.rejects(resolveCaller({ store, paseo: null, agentId: "s1" }), /pass `project` \(one of: app \(\/Users\/me\/app\)\)/);
  await assert.rejects(resolveCaller({ store, paseo: null, agentId: "s1", project: "nope" }), /Unknown project "nope"/);
});

test("callerProject gives the task agent's project, the worktree's repo, or the explicit one", async () => {
  const { store } = setup();
  const paseo = fakePaseo({ s1: { title: "x", cwd: "/Users/me/.paseo/worktrees/x/fix", workspaceId: "w1" } }, { w1: "/Users/me/app" });
  assert.deepEqual(await callerProject({ store, paseo: null, agentId: "build" }), { path: "/Users/me/app", name: "app" });
  assert.deepEqual(await callerProject({ store, paseo, agentId: "s1" }), { path: "/Users/me/app", name: "app" });
  assert.deepEqual(await callerProject({ store, paseo, agentId: "s1", project: "docs" }), { path: "/Users/me/docs", name: "docs" });
  assert.deepEqual(await callerProject({ store, paseo, agentId: null, project: "/Users/me/docs/" }), { path: "/Users/me/docs", name: "docs" });
});

test("callerProject is null when the project can't be told, and still rejects an unknown explicit one", async () => {
  const { store } = setup();
  const paseo = fakePaseo({ s1: { title: "x", cwd: "/tmp/scratch" } });
  assert.equal(await callerProject({ store, paseo, agentId: "s1" }), null);
  assert.equal(await callerProject({ store, paseo, agentId: null }), null);
  assert.equal(await callerProject({ store, paseo: null, agentId: "s1" }), null);
  await assert.rejects(callerProject({ store, paseo, agentId: "s1", project: "nope" }), /Unknown project "nope"/);
});

test("callerLabel names a task agent by its step or hook, and other agents by their session", async () => {
  const { store, task } = setup();
  store.attachAgent({ taskId: task.id, agentId: "qa", stepId: "test", role: "hook", title: "QA", state: "working", hook: "QA" });
  store.attachAgent({ taskId: task.id, agentId: "chat", stepId: null, role: "adhoc", title: "Chat", state: "finished" });
  const paseo = fakePaseo({ s1: { title: "Debug imports", cwd: "/Users/me/app" }, s2: { title: null, cwd: "/Users/me/app" } });
  assert.equal(await callerLabel({ store, tracks: builtinTracks, paseo, agentId: "build" }), "Build agent");
  assert.equal(await callerLabel({ store, tracks: builtinTracks, paseo, agentId: "qa" }), "QA agent");
  assert.equal(await callerLabel({ store, tracks: builtinTracks, paseo, agentId: "chat" }), "ad-hoc agent");
  assert.equal(await callerLabel({ store, tracks: builtinTracks, paseo, agentId: "s1" }), "session “Debug imports”");
  assert.equal(await callerLabel({ store, tracks: builtinTracks, paseo, agentId: "s2abcdef99" }), "session s2abcdef");
  assert.equal(await callerLabel({ store, tracks: builtinTracks, paseo: null, agentId: "s1" }), "session s1");
});

const ONLY_DRIVEN = /Only a session you're driving can start work/;

test("a step agent can't start work: it runs unattended", async () => {
  const { store } = setup();
  const paseo = fakePaseo({ build: { title: "FEAT-1 · Build", cwd: "/Users/me/app" } });
  const driven = await drivenSession({ store, paseo, agentId: "build" });
  assert.equal(driven.ok, false);
  assert.match(!driven.ok ? driven.reason : "", ONLY_DRIVEN);
});

test("a subagent can't start work, told by its parent id or its parent label", async () => {
  const { store } = setup();
  const paseo = fakePaseo({
    byId: { title: "Helper", cwd: "/Users/me/app", parentAgentId: "s1" },
    byLabel: { title: "Helper", cwd: "/Users/me/app", labels: { "paseo.parent-agent-id": "s1" } },
  });
  assert.equal((await drivenSession({ store, paseo, agentId: "byId" })).ok, false);
  assert.equal((await drivenSession({ store, paseo, agentId: "byLabel" })).ok, false);
});

test("an agent the tracker launched can't start work even before it's registered", async () => {
  const { store } = setup();
  const paseo = fakePaseo({ fresh: { title: "FEAT-1 · Build", cwd: "/Users/me/app", labels: { "multitrack.task": "tsk_1" } } });
  assert.equal((await drivenSession({ store, paseo, agentId: "fresh" })).ok, false);
});

test("a hook agent can't start work", async () => {
  const { store, task } = setup();
  store.attachAgent({ taskId: task.id, agentId: "qa", stepId: "test", role: "hook", hook: "QA", title: "QA", state: "working" });
  assert.equal((await drivenSession({ store, paseo: fakePaseo({ qa: { title: "QA", cwd: "/x" } }), agentId: "qa" })).ok, false);
});

test("a session Paseo can't describe isn't trusted to start work", async () => {
  const { store } = setup();
  const driven = await drivenSession({ store, paseo: fakePaseo({}), agentId: "ghost" });
  assert.equal(driven.ok, false);
  assert.match(!driven.ok ? driven.reason : "", /Can't tell whether you're driving this session/);
  assert.equal((await drivenSession({ store, paseo: null, agentId: "ghost" })).ok, false);
});

test("a session you're driving may start work, named by its Paseo title", async () => {
  const { store, task } = setup();
  store.attachAgent({ taskId: task.id, agentId: "adhoc", stepId: null, role: "adhoc", title: "Side question", state: "working" });
  const paseo = fakePaseo({
    adhoc: { title: "Side question", cwd: "/x" },
    s1: { title: "Debug imports", cwd: "/Users/me/app", parentAgentId: null, labels: {} },
    s2: { title: null, cwd: "/Users/me/app" },
  });
  assert.deepEqual(await drivenSession({ store, paseo, agentId: "adhoc" }), { ok: true, title: "Side question" });
  assert.deepEqual(await drivenSession({ store, paseo, agentId: "s1" }), { ok: true, title: "Debug imports" });
  assert.deepEqual(await drivenSession({ store, paseo, agentId: "s2" }), { ok: true, title: "session s2" });
});
