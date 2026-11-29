import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { HostSettings } from "../server/host-settings.ts";
import { createReconciler, describeWait, snapshotState, trackLifecycle } from "../server/lifecycle.ts";
import { Store } from "../server/store.ts";
import { Workflow } from "../server/workflow.ts";
import { PaseoRef } from "../server/paseo-ref.ts";
import { CALLER_ENV, MCP_SERVER_NAME, type McpScope } from "../server/mcp.ts";
import { builtinPromptedTracks, builtinTracks } from "./fixtures/templates.ts";

test("a plan approval's message is the plan, from its detail, else its input", () => {
  assert.deepEqual(describeWait({ kind: "plan", input: { plan: "1. Do it" } }), { kind: "plan", message: "1. Do it", questions: [] });
  assert.equal(describeWait({ kind: "plan", detail: { type: "plan", text: "## Plan\n1. Read" }, input: { plan: "other" } }).message, "## Plan\n1. Read");
  assert.equal(describeWait({ kind: "plan", input: { plan: 3 } }).message, null);
});

test("a plan approval with an id can be answered", () => {
  assert.deepEqual(describeWait({ id: "r1", kind: "plan", name: "ExitPlanMode", input: { plan: "1. Do it" } }), {
    kind: "plan",
    message: "1. Do it",
    questions: [],
    request: { requestId: "r1", tool: "ExitPlanMode", summary: null, actions: [] },
  });
});

test("any other request kind is a permission request", () => {
  assert.deepEqual(describeWait({ kind: "tool", input: { command: "rm -rf build" } }), { kind: "permission", message: null, questions: [] });
});

test("a permission request with an id can be answered: its tool and one line of its detail", () => {
  const request = (detail: unknown) => describeWait({ id: "r1", kind: "tool", name: "Bash", detail }).request;
  assert.deepEqual(request({ type: "shell", command: "npm test" }), { requestId: "r1", tool: "Bash", summary: "npm test", actions: [] });
  assert.equal(request({ type: "edit", filePath: "src/a.ts", newString: "x" })?.summary, "src/a.ts");
  assert.equal(request({ type: "write", filePath: "b.md" })?.summary, "b.md");
  assert.equal(request({ type: "read", filePath: "c.ts" })?.summary, "c.ts");
  assert.equal(request({ type: "search", query: "todo" })?.summary, "todo");
  assert.equal(request({ type: "fetch", url: "https://example.com" })?.summary, "https://example.com");
});

test("a permission request without a readable detail is summed up by its title, else not at all", () => {
  assert.equal(describeWait({ id: "r1", kind: "tool", name: "Bash", title: "Run the tests" }).request?.summary, "Run the tests");
  assert.equal(describeWait({ id: "r1", kind: "tool", name: "Bash", detail: { type: "unknown", input: {} } }).request?.summary, null);
});

test("a request's text keeps its real lines and spacing, with only its ends trimmed and CRLF normalised", () => {
  const summary = (command: string) => describeWait({ id: "r1", kind: "tool", name: "Bash", detail: { type: "shell", command } }).request?.summary;
  assert.equal(summary("  git   commit\n   -m x  "), "git   commit\n   -m x");
  assert.equal(summary("echo ok\r\n\nrm -rf ~\n"), "echo ok\n\nrm -rf ~");
  assert.equal(describeWait({ id: "r1", kind: "tool", name: "Bash", title: "Run\n  the   tests" }).request?.summary, "Run\n  the   tests");
});

test("a permission request over 8,000 characters is cut, and one that fits has no cut key", () => {
  const request = (command: string) => describeWait({ id: "r1", kind: "tool", name: "Bash", detail: { type: "shell", command } }).request;
  assert.deepEqual(request("x".repeat(8001)), { requestId: "r1", tool: "Bash", summary: "x".repeat(8000), cut: true, actions: [] });
  assert.ok(!("cut" in request("x".repeat(8000))!));
  assert.equal(request("x".repeat(8000))?.summary?.length, 8000);
});

test("a plan's request text is capped but never cut: its text is the plan", () => {
  const request = describeWait({ id: "r1", kind: "plan", name: "ExitPlanMode", title: "x".repeat(8001) }).request;
  assert.equal(request?.summary?.length, 8000);
  assert.ok(!("cut" in request!));
});

test("a permission request's summary never reads its raw input", () => {
  const wait = describeWait({ id: "r1", kind: "tool", name: "Bash", input: { command: "curl -H 'token: s3cret'" } });
  assert.ok(!JSON.stringify(wait).includes("s3cret"));
  assert.equal(wait.request?.summary, null);
});

test("a permission request without an id can't be answered", () => {
  assert.equal(describeWait({ kind: "tool", name: "Bash", detail: { type: "shell", command: "ls" } }).request, undefined);
});

test("mode and other requests are permission requests that can be answered", () => {
  for (const kind of ["mode", "other"]) {
    const wait = describeWait({ id: "r1", kind, name: "SwitchMode", title: "Switch to edit" });
    assert.equal(wait.kind, "permission");
    assert.deepEqual(wait.request, { requestId: "r1", tool: "SwitchMode", summary: "Switch to edit", actions: [] });
  }
});

test("an interactive question lists its questions, trimmed, with their options, and no message", () => {
  const wait = describeWait({
    kind: "question",
    input: {
      questions: [
        { question: " Which DB? ", options: [{ label: "Postgres", description: " We run it already " }, { label: "SQLite" }, { description: "no label" }, { label: 7 }] },
        { question: "Keep the old table?" },
      ],
    },
  });
  assert.deepEqual(wait, {
    kind: "question",
    message: null,
    questions: [
      { text: "Which DB?", recommended: null, options: [{ label: "Postgres", description: "We run it already" }, { label: "SQLite", description: null }] },
      { text: "Keep the old table?", recommended: null, options: [] },
    ],
    prompt: null,
  });
});

test("a question leaves out the comment field named by commentHeader, and blank questions", () => {
  const wait = describeWait({
    kind: "question",
    input: { questions: [{ question: "Ship it?", header: "Ship" }, { question: "", header: "Blank" }, { question: "Anything else?", header: "Comment" }] },
    metadata: { commentHeader: "Comment" },
  });
  assert.deepEqual(wait.questions.map((q) => q.text), ["Ship it?"]);
});

test("a question without readable questions has none", () => {
  const none = { kind: "question", message: null, questions: [], prompt: null };
  assert.deepEqual(describeWait({ kind: "question" }), none);
  assert.deepEqual(describeWait({ kind: "question", input: { questions: "Which DB?" } }), none);
  assert.deepEqual(describeWait({ kind: "question", input: { questions: [{ header: "DB" }, { question: 42 }] } }), none);
});

test("no snapshot says nothing", () => {
  assert.equal(snapshotState(null), null);
  assert.equal(snapshotState(undefined), null);
});

test("an archived snapshot is archived, whatever else it reports", () => {
  const pending = [{ kind: "plan" }];
  assert.deepEqual(snapshotState({ status: "running", archivedAt: "2026-10-07T00:00:00Z", pendingPermissions: pending }), { state: "archived", wait: null });
});

test("the newest pending request decides what the agent waits on", () => {
  const read = snapshotState({ status: "running", pendingPermissions: [{ kind: "tool" }, { kind: "question", input: { questions: [{ question: "Which DB?" }] } }] });
  assert.deepEqual(read, { state: "permission", wait: { kind: "question", message: null, questions: [{ text: "Which DB?", recommended: null, options: [] }], prompt: null } });
  const answerable = snapshotState({ status: "running", pendingPermissions: [{ id: "req_2", kind: "question", input: { questions: [{ question: "Which DB?", header: "DB" }] } }] });
  assert.deepEqual(answerable?.wait?.prompt, { requestId: "req_2", headers: ["DB"] }, "with what answering it needs");
});

test("without pending requests the status decides the state", () => {
  const state = (status: string) => snapshotState({ status, pendingPermissions: [] })?.state ?? null;
  assert.equal(state("running"), "working");
  assert.equal(state("initializing"), "working");
  assert.equal(state("idle"), "finished");
  assert.equal(state("error"), "failed");
  assert.equal(state("closed"), "canceled");
  assert.equal(state("something-new"), null);
  assert.deepEqual(snapshotState({ status: "idle" }), { state: "finished", wait: null });
});

test("an idle agent with background work still running is working, as Paseo buckets it", () => {
  assert.deepEqual(snapshotState({ status: "idle", backgroundWork: { count: 1 } }), { state: "working", wait: null });
  assert.deepEqual(snapshotState({ status: "idle", backgroundWork: { count: 0 } }), { state: "finished", wait: null });
  assert.equal(snapshotState({ status: "error", backgroundWork: { count: 1 } })?.state, "failed");
});

type Paseo = Parameters<ReturnType<typeof createReconciler>>[0];

function reconcilerSetup(intervalMs: number) {
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  const refreshed: string[] = [];
  let afterRefresh = 0;
  const paseo = {
    agents: { ref: (id: string) => ({ refresh: async () => (refreshed.push(id), { agent: { status: "running" } }) }) },
  } as unknown as Paseo;
  const reconcile = createReconciler(store, intervalMs, async () => {
    afterRefresh++;
  });
  return { refreshed, afterRefreshCount: () => afterRefresh, run: () => reconcile(paseo) };
}

test("the reconciler re-reads busy agents at most once per interval", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { refreshed, afterRefreshCount, run } = reconcilerSetup(10_000);

  await run();
  assert.deepEqual(refreshed, ["a1"]);
  assert.equal(afterRefreshCount(), 1);

  t.mock.timers.tick(9_999);
  await run();
  assert.deepEqual(refreshed, ["a1"], "a second pass inside the interval is skipped");
  assert.equal(afterRefreshCount(), 1);

  t.mock.timers.tick(1);
  await run();
  assert.deepEqual(refreshed, ["a1", "a1"]);
  assert.equal(afterRefreshCount(), 2);
});

test("the interval counts from the pass that ran, not from the skipped ones", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { refreshed, run } = reconcilerSetup(10_000);
  await run();
  t.mock.timers.tick(6_000);
  await run();
  t.mock.timers.tick(6_000);
  await run();
  assert.equal(refreshed.length, 2);
});

test("an interactive question's own leading number is dropped, since every surface numbers the list", () => {
  const wait = describeWait({ kind: "question", input: { questions: [{ question: "1. Which DB?" }, { question: "**2.** Keep it?" }, { question: "2026 plan?" }] } });
  assert.deepEqual(wait.questions.map((q) => q.text), ["Which DB?", "Keep it?", "2026 plan?"]);
});

test("an interactive question keeps what answering it needs: its request id and each question's header", () => {
  const wait = describeWait({
    id: "req_1",
    kind: "question",
    input: {
      questions: [
        { question: "Which DB?", header: "DB", options: [{ label: "Postgres" }] },
        { question: "Which checks?", header: "Checks", multiSelect: true, options: [{ label: "Lint" }, { label: "Tests" }] },
        { question: "Anything else?", header: "Comment" },
      ],
    },
    metadata: { commentHeader: "Comment" },
  });
  assert.deepEqual(wait.prompt, { requestId: "req_1", headers: ["DB", "Checks"] });
  assert.deepEqual(wait.questions.map((q) => q.multiSelect), [undefined, true]);

  const question = { question: "Which DB?", header: "DB" };
  assert.equal(describeWait({ kind: "question", input: { questions: [question] } }).prompt, null, "no request id");
  assert.equal(describeWait({ id: "req_1", kind: "question", input: { questions: [question, { question: "Why?" }] } }).prompt, null, "a question without a header");
  assert.equal(describeWait({ id: "req_1", kind: "question", input: { questions: [question, { header: "Blank" }] } }).prompt, null, "a question that couldn't be read");
  assert.equal(describeWait({ id: "req_1", kind: "plan" }).prompt, undefined, "a plan approval");
});

// --- Lifecycle hooks, driven through a fake hook registry (BUG-183) ---

const WORKTREE = "/wt/task-quick-7";
const WS = "ws-quick-7";

type Created = {
  config: { mcpServers?: Record<string, { url: string }>; toolPolicy?: { preapproved?: unknown[] } };
  env?: Record<string, string>;
};

/** A Quick fix task in Review whose step agent reported blocked, and trackLifecycle hooked into a fake registry. */
function hooked(paseo: object = {}) {
  let t = 0;
  const now = () => new Date(Date.UTC(2026, 9, 28, 1, 49, 0) + 1000 * t++).toISOString();
  const store = new Store(new DatabaseSync(":memory:"), builtinPromptedTracks, now);
  const task = store.createTask({ title: "Helper probe", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  store.bindWorkspace(task.id, WS, WORKTREE);
  store.moveTask(task.id, "review");
  store.attachAgent({ taskId: task.id, agentId: "review-1", stepId: "review", role: "step", title: "Review", state: "working" });
  store.setOutcome("review-1", { kind: "blocked", message: "No PR to review" });
  store.setAgentState("review-1", "finished", { summary: "Agent finished", lastMessage: "Blocked" });

  const on = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  const before = new Map<string, (input: unknown, ctx: unknown) => unknown>();
  const server = {
    on: (name: string, fn: (e: unknown, c: unknown) => Promise<void>) => (on.set(name, fn), () => {}),
    before: (name: string, fn: (i: unknown, c: unknown) => unknown) => (before.set(name, fn), () => {}),
  };
  const attachmentFor = (scope: McpScope) => ({
    mcpServers: { [MCP_SERVER_NAME]: { type: "http" as const, url: `http://mcp/?scope=${scope}`, headers: {}, alwaysLoad: true } },
    toolPolicy: { preapproved: [] },
  });
  const workflow = new Workflow(store, builtinPromptedTracks, () => []);
  const closed: string[] = [];
  let pokes = 0;
  const hooks = { closed: (id: string) => void closed.push(id), poke: () => void pokes++ };
  const settings = new HostSettings(join(mkdtempSync(join(tmpdir(), "lifecycle-")), "host-settings.json"), () => {});
  trackLifecycle(server as never, store, workflow, attachmentFor, settings, new PaseoRef(), () => {}, hooks);
  const ctx = { paseo };
  const agent = (props: object) => ({ workspaceId: WS, parentAgentId: null, provider: "claude", cwd: WORKTREE, title: null, ...props });
  return {
    store,
    task,
    closed,
    pokes: () => pokes,
    emit: (name: string, event: object) => on.get(name)!(event, ctx),
    created: (props: object) => on.get("agent.created")!({ agent: agent(props) }, ctx),
    beforeCreate: (config: object) =>
      before.get("agent.create")!({ request: { config: { provider: "claude", cwd: WORKTREE, ...config } } }, ctx) as Created | undefined,
    sessionOpen: (request: { agentId: string; reason: string; env: Record<string, string> }) =>
      before.get("agent.session_open")!({ request: { provider: "codex", ...request } }, ctx),
    agent,
  };
}

test("an agent another agent created in a task's workspace isn't adopted: it's that agent's helper", async () => {
  const { store, task, created } = hooked();
  await created({ id: "helper-1", parentAgentId: "review-1", title: "Review helper · QUICK-1 · Review" });
  assert.deepEqual(store.agentsForTask(task.id).map((a) => a.agentId), ["review-1"]);
});

test("an agent started by hand in a task's workspace still joins the task as an ad-hoc session", async () => {
  const { store, created } = hooked();
  await created({ id: "byhand-1" });
  assert.equal(store.agent("byhand-1")?.role, "adhoc");
});

test("an internal agent in a task's worktree gets no tracker tools", () => {
  const { beforeCreate } = hooked();
  assert.equal(beforeCreate({ internal: true }), undefined, "nor a caller token");
  assert.ok(beforeCreate({})?.config.mcpServers?.[MCP_SERVER_NAME], "a hand-started agent there still gets them");
});

test("a tracker error in the agent-create and session-open hooks leaves Paseo's request untouched", () => {
  const { store, beforeCreate, sessionOpen } = hooked();
  store.taskIdForDirectory = () => {
    throw new Error("database is locked");
  };
  store.bindCallerToken = () => {
    throw new Error("database is locked");
  };
  assert.equal(beforeCreate({}), undefined);
  assert.equal(sessionOpen({ agentId: "a1", reason: "create", env: undefined as never }), undefined);
});

const callerParam = (created: Created | undefined) => new URL(created!.config.mcpServers![MCP_SERVER_NAME]!.url).searchParams.getAll("caller");

test("a hand-started agent gets a caller token in its tracker URL and its env, a different one each time", () => {
  const { beforeCreate } = hooked();
  const first = beforeCreate({});
  const token = first?.env?.MULTITRACK_CALLER_TOKEN;
  assert.ok(token);
  assert.deepEqual(callerParam(first), [token]);
  assert.notEqual(beforeCreate({})?.env?.[CALLER_ENV], token);
});

test("agent.closed hands a tracked, live session to the reconciler to check, and nothing else", async () => {
  const { store, closed, pokes, emit, agent } = hooked();
  await emit("agent.closed", { agent: agent({ id: "review-1" }) });
  await emit("agent.closed", { agent: agent({ id: "someone-else" }) });
  assert.deepEqual(closed, ["review-1"]);
  assert.ok(pokes() > 0, "the reconciler's ticker is woken");
  assert.equal(store.agent("review-1")?.state, "finished", "a close alone isn't a deletion: daemon shutdown closes every session");
});

test("a turn end reads the turn's last message from Paseo, since the daemon's event carries no timeline", async () => {
  const entries = [
    { item: { type: "assistant_message", text: "Old turn.\n[[outcome: blocked]]" }, turnId: "t0" },
    { item: { type: "assistant_message", text: "Planned.\n[[outcome: done]]\nThe plan" }, turnId: "t1" },
  ];
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "idle" } }), timeline: { refetch: async () => ({ entries }) } }) } };
  const { store, emit, agent } = hooked(paseo);
  const task = store.createTask({ title: "Plan it", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(task.id, "plan");
  store.attachAgent({ taskId: task.id, agentId: "plan-1", stepId: "plan", role: "step", title: "Plan", state: "working" });
  await emit("agent.turn_ended", { agent: agent({ id: "plan-1", workspaceId: null }), turnId: "t1", outcome: { kind: "completed" } });
  assert.equal(store.agent("plan-1")?.outcome?.kind, "done");
  assert.equal(store.getTask(task.id).gate, "approval");
});

async function endTurnReading(entries: object[], turnId: string, refresh: () => Promise<unknown> = async () => ({ agent: { status: "idle" } })) {
  const paseo = { agents: { ref: () => ({ refresh, timeline: { refetch: async () => ({ entries }) } }) } };
  const { store, emit, agent } = hooked(paseo);
  const task = store.createTask({ title: "Plan it", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(task.id, "plan");
  store.attachAgent({ taskId: task.id, agentId: "plan-1", stepId: "plan", role: "step", title: "Plan", state: "working" });
  await emit("agent.turn_ended", { agent: agent({ id: "plan-1", workspaceId: null }), turnId, outcome: { kind: "completed" } });
  return store.agent("plan-1");
}

test("a turn end reads from Paseo what the agent left running: background work holds a turn without a report, not one with", async () => {
  const background = async () => ({ agent: { status: "idle", backgroundWork: { count: 1 } } });
  const held = await endTurnReading([{ item: { type: "assistant_message", text: "Started the reviewers." }, turnId: "t1" }], "t1", background);
  assert.equal(held?.state, "working");
  const routed = await endTurnReading([{ item: { type: "assistant_message", text: "Planned.\n[[outcome: done]]" }, turnId: "t1" }], "t1", background);
  assert.equal(routed?.state, "finished");
  assert.equal(routed?.outcome?.kind, "done");
});

test("a turn end whose agent can't be read from Paseo ends as before", async () => {
  const ended = await endTurnReading([{ item: { type: "assistant_message", text: "Done for now." }, turnId: "t1" }], "t1", () => Promise.reject(new Error("daemon unreachable")));
  assert.equal(ended?.state, "finished");
});

test("a turn reusing an earlier run's id doesn't read that run's message from the timeline", async () => {
  const ended = await endTurnReading(
    [
      { item: { type: "assistant_message", text: "Earlier run.\n[[outcome: blocked]]" }, turnId: "t1" },
      { item: { type: "assistant_message", text: "Its next turn." }, turnId: "t2" },
      { item: { type: "user_message", text: "Go on" }, turnId: "t1" },
    ],
    "t1",
  );
  assert.ok(!ended?.outcome, "the new run wrote no message, so it has no marker");
});

test("a row without a turn id doesn't cut a turn short when its message is read", async () => {
  const ended = await endTurnReading(
    [
      { item: { type: "assistant_message", text: "Planned.\n[[outcome: done]]" }, turnId: "t1" },
      { item: { type: "tool_call", name: "note" } },
      { item: { type: "reasoning", text: "Wrapping up" }, turnId: "t1" },
    ],
    "t1",
  );
  assert.equal(ended?.outcome?.kind, "done");
});

// --- The reconciler and deleted sessions (BUG-183 B) ---

function reconcilerWith(refresh: (id: string) => Promise<unknown>) {
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  const paseo = { agents: { ref: (id: string) => ({ refresh: () => refresh(id) }) } } as unknown as Paseo;
  const reconcile = createReconciler(store, 0);
  return { store, task, reconcile, run: () => reconcile(paseo) };
}

test("a busy session Paseo no longer knows (refresh resolves null) is gone: not live, and archive_task goes ahead", async () => {
  const { store, task, run } = reconcilerWith(async () => null);
  await run();
  assert.equal(store.agent("a1")?.state, "archived");
  assert.equal(store.getTask(task.id).currentAgentId, null);
  assert.doesNotThrow(() => store.archiveTask(task.id, "you"));
});

test("a busy closed session the busy pass finds gone isn't read again as closed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const reads: string[] = [];
  const { reconcile, run } = reconcilerWith(async (id) => (reads.push(id), null));
  reconcile.closed("a1");
  t.mock.timers.tick(2_000);
  await run();
  assert.equal(reconcile.pending(), false);
  await run();
  assert.deepEqual(reads, ["a1"]);
});

test("a refresh that fails leaves the session as it was", async () => {
  const { store, run } = reconcilerWith(async () => {
    throw new Error("daemon unreachable");
  });
  await run();
  assert.equal(store.agent("a1")?.state, "working");
});

test("a closed session is read again once storage has caught up: gone if Paseo no longer knows it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let known = true;
  const { store, task, reconcile, run } = reconcilerWith(async () => (known ? { agent: { status: "closed" } } : null));
  store.setAgentState("a1", "finished");
  reconcile.closed("a1");
  // Delete closes the session before removing it, so a read right away still finds it.
  known = false;
  await run();
  assert.equal(store.agent("a1")?.state, "finished", "not read before storage caught up");
  t.mock.timers.tick(2_000);
  await run();
  assert.equal(store.agent("a1")?.state, "archived");
  assert.equal(store.getTask(task.id).currentAgentId, null);
  assert.equal(reconcile.pending(), false);
});

test("a closed session Paseo still has (daemon shutdown, a plain close) stays as it was, and isn't read again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const reads: string[] = [];
  const { store, reconcile, run } = reconcilerWith(async (id) => (reads.push(id), { agent: { status: "closed" } }));
  store.setAgentState("a1", "finished");
  reconcile.closed("a1");
  t.mock.timers.tick(2_000);
  await run();
  await run();
  assert.equal(store.agent("a1")?.state, "finished");
  assert.deepEqual(reads, ["a1"]);
});

test("two reconciler calls at once share one pass", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let reads = 0;
  const { run } = reconcilerWith(async () => (reads++, await gate, { agent: { status: "running" } }));
  const first = run();
  const second = run();
  release();
  await Promise.all([first, second]);
  assert.equal(reads, 1);
});

test("an agent that reported but waits on a pending request with its shells running isn't routed by the reconciler", async () => {
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  store.setOutcome("a1", { kind: "done", message: "Implemented" });
  const pendingPermissions = [{ id: "r1", kind: "tool", name: "Bash", detail: { type: "shell", command: "rm -rf dist" } }];
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "idle", pendingPermissions, backgroundWork: { count: 1 } } }) }) } } as unknown as Paseo;
  const routed: string[] = [];
  await createReconciler(store, 0, undefined, async (_paseo, agentId) => void routed.push(agentId))(paseo);
  assert.deepEqual(routed, []);
  assert.equal(store.agent("a1")?.state, "permission");
});

test("a reconciler pass replaces a request's stored older text", async () => {
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks);
  const task = store.createTask({ title: "Playlist import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  store.moveTask(task.id, "build");
  store.attachAgent({ taskId: task.id, agentId: "a1", stepId: "build", role: "step", title: "Build", state: "working" });
  const older = { requestId: "r1", tool: "Bash", summary: `${"x".repeat(119)}…`, actions: [] };
  store.setAgentState("a1", "permission", { summary: "Agent asked for permission", wait: { kind: "permission", message: null, questions: [], request: older } });
  const command = `${"x".repeat(200)}\n  done`;
  const pendingPermissions = [{ id: "r1", kind: "tool", name: "Bash", detail: { type: "shell", command } }];
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "running", pendingPermissions } }) }) } } as unknown as Paseo;
  await createReconciler(store, 0)(paseo);
  assert.equal(store.getTask(task.id).ball.request?.summary, command);
});

test("a request keeps the provider's actions as given, skipping unreadable ones, and never its suggestions", () => {
  const wait = describeWait({
    id: "r1",
    kind: "plan",
    name: "ExitPlanMode",
    input: { plan: "1. Do it" },
    actions: [
      { id: "implement", label: "Implement", behavior: "allow", variant: "primary", intent: "implement" },
      { id: "dismiss", label: "Keep planning", behavior: "deny", variant: "danger" },
      { id: "odd", label: "Odd", behavior: "maybe" },
      { label: "No id", behavior: "allow" },
      { id: "plain", label: "Plain", behavior: "allow", variant: "loud" },
    ],
    suggestions: [{ type: "addRules", rules: ["Bash(*)"] }],
  } as Parameters<typeof describeWait>[0]);
  assert.deepEqual(wait.request?.actions, [
    { id: "implement", label: "Implement", behavior: "allow", variant: "primary" },
    { id: "dismiss", label: "Keep planning", behavior: "deny", variant: "danger" },
    { id: "plain", label: "Plain", behavior: "allow" },
  ]);
  assert.ok(!JSON.stringify(wait).includes("addRules"));
});

test("a session opened for creation binds its caller token to its agent; resume, refresh and import don't bind", async () => {
  const { store, sessionOpen } = hooked();
  assert.equal(await sessionOpen({ agentId: "codex-1", reason: "create", env: { [CALLER_ENV]: "tok-1" } }), undefined, "the request goes on unchanged");
  assert.equal(store.callerAgent("tok-1"), "codex-1");
  for (const reason of ["resume", "refresh", "import"]) await sessionOpen({ agentId: `codex-${reason}`, reason, env: { [CALLER_ENV]: `tok-${reason}` } });
  assert.equal(store.callerAgent("tok-resume"), null);
  assert.equal(store.callerAgent("tok-refresh"), null);
  assert.equal(store.callerAgent("tok-import"), null);
  await sessionOpen({ agentId: "claude-1", reason: "create", env: {} });
});

test("a step agent's config, which already has the tracker, gets a fresh caller token and keeps its scope and preapprovals", () => {
  const { beforeCreate } = hooked();
  const preapproved = [{ kind: "mcp", server: MCP_SERVER_NAME, tool: "report_outcome" }];
  const created = beforeCreate({
    mcpServers: { [MCP_SERVER_NAME]: { type: "http", url: "http://mcp/?s=x&scope=task&caller=copied", headers: {}, alwaysLoad: true } },
    toolPolicy: { preapproved },
  });
  const token = created?.env?.[CALLER_ENV];
  assert.ok(token && token !== "copied");
  assert.deepEqual(callerParam(created), [token], "the copied token is replaced, not joined by a second");
  assert.equal(new URL(created!.config.mcpServers![MCP_SERVER_NAME]!.url).searchParams.get("scope"), "task");
  assert.deepEqual(created!.config.toolPolicy?.preapproved, preapproved);
});
