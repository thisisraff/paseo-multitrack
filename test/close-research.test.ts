import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Attachments } from "../server/attachments.ts";
import type { OriginPaseo } from "../server/origin.ts";
import { Store } from "../server/store.ts";
import { listTaskRows } from "../server/task-list.ts";
import { taskToolHandlers } from "../server/task-tools.ts";
import { Workflow } from "../server/workflow.ts";
import { trackSource, type PromptedTrack, type TrackSource } from "../shared/tracks.ts";
import { BUILTIN_PROMPTED_TRACKS, builtinPromptedTracks } from "./fixtures/templates.ts";
import { fakeGateway } from "./fakes.ts";

// close_research (DESIGN decision 18): bots close the Research and Spike cards waiting in Decide.

const bot = (id: string, title: string, workspaceId?: string) => ({ title, cwd: "/repo", labels: { "paseo-bots.bot": id }, ...(workspaceId ? { workspaceId } : {}) });

const AGENTS: Record<string, { title: string; cwd: string; workspaceId?: string; parentAgentId?: string; labels?: Record<string, string> }> = {
  scout: bot("bot-scout", "Look into queues", "ws-scout"),
  scout2: bot("bot-scout", "Another chat", "ws-scout"),
  lead: bot("bot-lead", "Morning round", "ws-lead"),
  other: bot("bot-other", "Other Bot"),
  session: { title: "Debug imports", cwd: "/repo" },
  step: bot("bot-scout", "RES-1 · Research"),
  hook: bot("bot-scout", "RES-1 · Look"),
  helper: { ...bot("bot-scout", "Helper"), parentAgentId: "scout" },
};
const WORKSPACES: Record<string, string> = { "ws-scout": "Scout", "ws-lead": "CrateCheck Lead" };

const paseo: OriginPaseo = {
  agents: { ref: (id) => ({ refresh: async () => (AGENTS[id] ? { agent: AGENTS[id]! } : null) }) },
  workspaces: { ref: (id) => ({ refresh: async () => ({ projectRootPath: "/repo", title: WORKSPACES[id] ?? null }) }) },
  projects: { list: async () => ({ projects: [{ projectRootPath: "/repo", projectDisplayName: "repo" }] }) },
};

function setup(opts: { leads?: Record<string, string>; tracks?: TrackSource<PromptedTrack> } = {}) {
  const tracks = opts.tracks ?? builtinPromptedTracks;
  const store = new Store(new DatabaseSync(":memory:"), tracks);
  const workflow = new Workflow(store, tracks);
  const fake = fakeGateway();
  const handlers = taskToolHandlers({
    store,
    tracks,
    attachments: new Attachments(mkdtempSync(join(tmpdir(), "close-research-")), store),
    paseo: () => paseo,
    adoptablePr: async () => { throw new Error("unused"); },
    startFirstStep: async () => { throw new Error("unused"); },
    leads: () => opts.leads ?? { "/repo/": "bot-lead" },
    closeResearch: (taskId, close) => workflow.closeResearch(fake.gateway, taskId, close),
    reportOutcome: () => null,
    log: () => {},
  });
  /** A card in Decide, opened by `openedBy`'s create_task; null: from the New Task form. */
  const card = (openedBy: string | null = "scout", trackId = "research", step = "decide") => {
    const task = store.createTask({ title: "Pick a queue", description: "", trackId, projectPath: "/repo", projectName: "repo", ...(openedBy ? { origin: { via: "agent" as const, agentId: openedBy, taskId: null, title: "x" } } : {}) });
    store.moveTask(task.id, step);
    return store.getTask(task.id);
  };
  const close = (agentId: string, task: string, over: { handedOver?: boolean; outcome?: string } = {}) => handlers.closeResearch(agentId, { task, outcome: over.outcome ?? "Use SQLite", handedOver: over.handedOver ?? false });
  /** Asserts the close is refused with `why`, and that the card and its timeline stay as they were. */
  const refused = async (agentId: string, taskId: string, why: RegExp, over: { handedOver?: boolean } = {}) => {
    const before = [store.getTask(taskId), store.events(taskId), store.suggestions(taskId)];
    await assert.rejects(close(agentId, store.getTask(taskId).key, over), why);
    assert.deepEqual([store.getTask(taskId), store.events(taskId), store.suggestions(taskId)], before);
  };
  const line = (taskId: string) => store.events(taskId).find((e) => e.kind === "closed");
  const park = (taskId: string) => store.parkTask(taskId, store.getTask(taskId).ball);
  return { ...fake, store, workflow, handlers, card, close, refused, line, park };
}

test("the bot that opened a card closes it, from the same chat or another, named by its bot and linked to its chat", async () => {
  for (const chat of ["scout", "scout2"]) {
    for (const track of ["research", "spike"]) {
      const { store, card, close, line } = setup();
      const task = card("scout", track);
      assert.deepEqual(await close(chat, task.key), { key: task.key, title: "Pick a queue", suggestions: [] });
      assert.equal(store.getTask(task.id).stepId, "done");
      assert.equal(line(task.id)!.summary, "Closed by Scout: Use SQLite");
      assert.deepEqual(line(task.id)!.link, { kind: "agent", id: chat, openable: true });
      assert.ok(!store.events(task.id).some((e) => e.summary === "You finished Decide"));
    }
  }
});

test("the project's Lead closes a card another bot opened; an unrelated bot only one handed over", async () => {
  const { store, card, close, refused, line } = setup();
  const first = card();
  await close("lead", first.key);
  assert.equal(line(first.id)!.summary, "Closed by CrateCheck Lead: Use SQLite");
  const second = card();
  await refused("other", second.id, /opened by another bot, and you aren't repo's Lead/);
  await close("other", second.key, { handedOver: true });
  assert.equal(store.getTask(second.id).stepId, "done");
  assert.equal(line(second.id)!.summary, "Closed by Other Bot (handed over by you): Use SQLite", "no workspace title: the chat's own");
});

test("ordinary sessions, step agents, hook agents and subagents never close a card, handed over or not", async () => {
  const { store, card, refused } = setup();
  const task = card();
  const elsewhere = card();
  store.attachAgent({ taskId: elsewhere.id, agentId: "step", stepId: "research", role: "step", title: "Research", state: "working" });
  store.attachAgent({ taskId: elsewhere.id, agentId: "hook", stepId: "research", role: "hook", hook: "Look", title: "Look", state: "working" });
  for (const caller of ["session", "step", "hook", "helper", "gone"]) {
    await refused(caller, task.id, /Only a bot's own chat can close research/);
    await refused(caller, task.id, /Only a bot's own chat can close research/, { handedOver: true });
  }
});

test("a card from the New Task form, a session, a filed suggestion or an unreadable opener needs a handover, even from the Lead", async () => {
  const { store, card, close, refused, line } = setup();
  const source = card();
  store.attachAgent({ taskId: source.id, agentId: "scout", stepId: null, role: "adhoc", title: "x", state: "finished" });
  store.suggest(source.id, "scout", { title: "Compare brokers", description: "Why", trackId: "research" }, "Scout");
  const filed = store.fileSuggestion(store.suggestions(source.id)[0]!.id).task;
  store.moveTask(filed.id, "decide");
  for (const task of [card(null), card("session"), card("gone"), store.getTask(filed.id)]) {
    await refused("lead", task.id, /the developer's to close/);
    await refused("scout", task.id, /the developer's to close/);
    await close("lead", task.key, { handedOver: true });
    assert.equal(line(task.id)!.summary, "Closed by CrateCheck Lead (handed over by you): Use SQLite");
  }
});

test("a project without a Lead refuses every close", async () => {
  const { card, refused } = setup({ leads: { "/elsewhere": "bot-lead" } });
  const task = card();
  await refused("scout", task.id, /repo has no Lead in Multitrack's host settings/);
  await refused("lead", task.id, /has no Lead/, { handedOver: true });
});

test("only Decide on Research or Spike can be closed, and only when it leads to Done", async () => {
  const { card, refused } = setup();
  for (const [track, step, why] of [["feature", "test", /is on Feature: only Research and Spike/], ["research", "research", /is in Research, not Decide/], ["research", "done", /is in Done, not Decide/]] as const) {
    await refused("scout", card("scout", track, step).id, why, { handedOver: true });
  }
  const research = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "research")!;
  const looping = trackSource<PromptedTrack>(BUILTIN_PROMPTED_TRACKS.map((t) => (t === research ? { ...t, steps: t.steps.map((s) => (s.id === "decide" ? { ...s, routes: { done: "research" } } : s)) } : t)));
  const rerouted = setup({ tracks: looping });
  await rerouted.refused("scout", rerouted.card().id, /doesn't go from Decide to Done/);
});

test("an archived card, a working session and an open PR each refuse, handed over or not", async () => {
  const { store, card, refused } = setup();
  const archived = card();
  store.archiveTask(archived.id, "you");
  await refused("scout", archived.id, /is archived/, { handedOver: true });
  const working = card();
  store.attachAgent({ taskId: working.id, agentId: "research-1", stepId: "research", role: "step", title: "Research", state: "working" });
  await refused("scout", working.id, /has a session working/, { handedOver: true });
  for (const state of ["open", "draft"] as const) {
    const withPr = card("scout", "spike");
    store.recordPullRequest(withPr.id, { number: 7, url: "https://github.com/o/r/pull/7", state }, "PR #7");
    await refused("scout", withPr.id, /has an open PR \(#7\)/, { handedOver: true });
  }
});

test("a Decide whose hooks failed refuses until they're settled", async () => {
  const tracks = trackSource<PromptedTrack>(BUILTIN_PROMPTED_TRACKS.map((t) => (t.id === "research" ? { ...t, steps: t.steps.map((s) => (s.id === "decide" ? { ...s, before: [{ kind: "agent" as const, name: "Look", prompt: "Look" }] } : s)) } : t)));
  const { store, workflow, gateway, card, refused } = setup({ tracks });
  const task = card("scout", "research", "research");
  gateway.createAgent = async () => { throw new Error("provider offline"); };
  await workflow.move(gateway, task.id, "decide", { stopRunning: true, runAutomation: true });
  assert.equal(store.getTask(task.id).wrapup?.state, "failed");
  await refused("scout", task.id, /hooks haven't finished/, { handedOver: true });
});

test("a parked card is closed only when handed over", async () => {
  const { store, card, close, refused, park } = setup();
  const task = card();
  park(task.id);
  assert.equal(store.getTask(task.id).parked, true);
  await refused("scout", task.id, /is parked by the developer/);
  await close("scout", task.key, { handedOver: true });
  assert.equal(store.getTask(task.id).stepId, "done");
});

test("of two closes at once, one lands and the other is refused", async () => {
  const { store, card, close } = setup();
  const task = card();
  const results = await Promise.allSettled([close("scout", task.key), close("lead", task.key)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(store.events(task.id).filter((e) => e.kind === "closed").length, 1);
});

test("closing leaves the suggested follow-ups as they are and returns the open ones", async () => {
  const { store, card, close } = setup();
  const task = card();
  for (const title of ["Build the importer", "Tidy logs"]) store.suggest(task.id, "r1", { title, description: "Why", trackId: "quick" }, "Research agent");
  store.dismissSuggestion(store.suggestions(task.id)[1]!.id);
  const before = store.suggestions(task.id);
  const closed = await close("scout", task.key);
  assert.deepEqual(closed.suggestions.map((s) => [s.title, s.state]), [["Build the importer", "open"]]);
  assert.deepEqual(store.suggestions(task.id), before);
});

test("list_tasks says who closed a Done task, until the developer moves it back; their own finish says nothing", async () => {
  const { store, workflow, gateway, card, close } = setup();
  const closedOf = (id: string) => listTaskRows(store, builtinPromptedTracks, { projectPath: null, step: "all", limit: 50 }).rows.find((r) => r.key === store.getTask(id).key)!.closed;
  const task = card();
  await close("lead", task.key);
  assert.equal(closedOf(task.id), "Closed by CrateCheck Lead: Use SQLite");
  store.moveTask(task.id, "decide");
  assert.equal(closedOf(task.id), null);
  await workflow.completeHumanStep(gateway, task.id);
  assert.equal(store.getTask(task.id).stepId, "done");
  assert.equal(closedOf(task.id), null, "the developer finished it this time");
  store.moveTask(task.id, "decide");
  await close("scout", task.key, { outcome: "Use Postgres" });
  assert.equal(closedOf(task.id), "Closed by Scout: Use Postgres");
});

test("a closed task keeps its line when it moves to another track's Done, and drops it once it's moved out and finished again", async () => {
  const { store, workflow, gateway, card, close } = setup();
  const task = card();
  await close("scout", task.key);
  store.moveTask(task.id, "done", "you", "spike");
  store.moveTask(task.id, "done", "you", "feature");
  assert.equal(store.closedLine(task.id), "Closed by Scout: Use SQLite");
  store.moveTask(task.id, "decide", "you", "research");
  await workflow.completeHumanStep(gateway, task.id);
  assert.equal(store.getTask(task.id).stepId, "done");
  assert.equal(store.closedLine(task.id), null);
});
