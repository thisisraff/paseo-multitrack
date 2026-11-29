import { test } from "node:test";
import assert from "node:assert/strict";
import { taskHooks, type HookAgent, type TaskHooksInput, hookFailurePrefill } from "../shared/hook-rows.ts";
import type { WrapupView } from "../shared/rpc.ts";

// The task's hook list (decision 60): one row per hook of its current step, with its state on this visit.

const entered = "2026-10-08T10:00:00.000Z";
const qa = [{ kind: "agent", name: "QA" }] as const;

const session = (over: Partial<HookAgent> = {}): HookAgent => ({
  agentId: "agent-1",
  stepId: "test",
  role: "hook",
  hook: "QA",
  state: "working",
  startedAt: "2026-10-08T10:00:05.000Z",
  outcome: null,
  // Unless a test says otherwise, the report was made in the session's latest turn.
  report: over.outcome ?? null,
  lastMessage: null,
  ...over,
});

const row = (agents: HookAgent[]) => taskHooks({ stepId: "test", before: [...qa], agents, enteredAt: entered, wrapup: null })[0];

test("a hook session's state reads as the row's state", () => {
  const cases: [Partial<HookAgent>, string, string | null][] = [
    [{ state: "working" }, "running", null],
    [{ state: "permission" }, "needs_you", null],
    [{ state: "finished", outcome: { kind: "question", message: "Which browser?" } }, "needs_you", "Which browser?"],
    [{ state: "finished", outcome: { kind: "blocked", message: "No app to start" } }, "needs_you", "No app to start"],
    [{ state: "failed" }, "failed", null],
    [{ state: "canceled" }, "stopped", null],
    [{ state: "finished", outcome: { kind: "done", message: "All checks pass" } }, "done", "All checks pass"],
    [{ state: "finished", outcome: { kind: "issues", message: "2 failures" } }, "done", "2 failures"],
    [{ state: "finished" }, "done", null],
    // A chat after its question: no longer waiting on you, and the report still reads as the result.
    [{ state: "finished", outcome: null, report: { kind: "question", message: "Which browser?" }, lastMessage: "Chrome it is" }, "done", "Which browser?"],
  ];
  for (const [over, state, detail] of cases) {
    assert.deepEqual(row([session(over)]), { name: "QA", kind: "agent", state, detail, agentId: "agent-1", current: false, earlier: [] }, JSON.stringify(over));
  }
});

test("an archived session reads as done, with no session to open", () => {
  assert.deepEqual(row([session({ state: "archived" })]), { name: "QA", kind: "agent", state: "done", detail: null, agentId: null, current: false, earlier: [] });
});

test("a hook with no session on this visit is skipped; a previous visit's session isn't its latest run", () => {
  assert.deepEqual(row([]), { name: "QA", kind: "agent", state: "skipped", detail: "Not started on this visit", agentId: null, current: false, earlier: [] });
  const previous = row([session({ startedAt: "2026-10-08T09:00:00.000Z", state: "finished" })]);
  assert.deepEqual([previous?.state, previous?.agentId], ["skipped", null]);
});

test("the newest session of the hook on this visit wins; other steps' and other hooks' sessions don't", () => {
  const rows = row([
    session({ agentId: "old", state: "failed", startedAt: "2026-10-08T10:00:01.000Z" }),
    session({ agentId: "new", state: "working", startedAt: "2026-10-08T10:05:00.000Z" }),
    session({ agentId: "build", stepId: "build", startedAt: "2026-10-08T10:06:00.000Z" }),
    session({ agentId: "other", hook: "Lint", startedAt: "2026-10-08T10:06:00.000Z" }),
    session({ agentId: "column", role: "step", hook: null, startedAt: "2026-10-08T10:06:00.000Z" }),
  ]);
  assert.equal(rows?.agentId, "new");
  assert.equal(rows?.state, "running");
});

test("rows keep the track's order; a script hook is a script; a step without hooks has none", () => {
  const before = [{ kind: "script", name: "Seed", command: "npm run seed" }, { kind: "agent", name: "QA" }] as const;
  const rows = taskHooks({ stepId: "test", before: [...before], agents: [session()], enteredAt: entered, wrapup: null });
  assert.deepEqual(rows.map((r) => [r.name, r.kind, r.state]), [["Seed", "script", "skipped"], ["QA", "agent", "running"]]);
  assert.deepEqual(taskHooks({ stepId: "build", before: [], agents: [], enteredAt: entered, wrapup: null }), []);
});

// Done (decision 57): the snapshot, then the wrap-up's frozen actions, in order.

const actions = [
  { kind: "agent", name: "Retro", prompt: "Write a retro" },
  { kind: "command", name: "Changelog", command: "npm run changelog", timeoutMinutes: 5 },
  { kind: "archive-workspace" },
] as const;

const retro = (over: Partial<HookAgent> = {}) => session({ agentId: "retro-1", stepId: "done", hook: "Retro", state: "finished", ...over });
const done = (wrapup: Partial<NonNullable<TaskHooksInput["wrapup"]>>, agents: HookAgent[] = [retro(), session({ agentId: "retro-2", stepId: "done", hook: "Retro" })]) =>
  taskHooks({
    stepId: "done",
    before: [],
    agents,
    enteredAt: entered,
    wrapup: { actions: [...actions], position: 0, state: "running", detail: null, agentId: null, results: [], ...wrapup },
  }).map((r) => [r.name, r.kind, r.state, r.detail, r.agentId, r.current]);

test("Done lists the snapshot first, then each action: past ones with their result, the current one marked, later ones waiting", () => {
  assert.deepEqual(done({ position: 1, state: "failed", detail: "exit 3", results: [{ result: "done", agentId: "retro-1" }] }), [
    ["Snapshot", "builtin", "done", null, null, false],
    ["Retro", "agent", "done", null, "retro-1", false],
    ["Changelog", "script", "failed", "exit 3", null, true],
    ["Archive the workspace", "builtin", "waiting", null, null, false],
  ]);
});

test("a past Done agent action shows its session's report as its detail", () => {
  const report = { kind: "done", message: "Retro written: `docs/retro.md`" } as const;
  assert.deepEqual(done({ position: 1, results: [{ result: "done", agentId: "retro-1" }] }, [retro({ outcome: report })])[1], ["Retro", "agent", "done", report.message, "retro-1", false]);
});

test("a past Done action without a session, or whose session has no report, has no detail", () => {
  assert.equal(done({ position: 1, results: [{ result: "done", agentId: null }] }, [retro({ outcome: { kind: "done", message: "Retro written" } })])[1]?.[3], null);
  assert.equal(done({ position: 1, results: [{ result: "done", agentId: "retro-1" }] }, [retro()])[1]?.[3], null);
  assert.deepEqual(done({ position: 2, results: [{ result: "done", agentId: null }, { result: "done", agentId: null }] }).map((r) => r[3]).slice(1, 3), [null, null]);
});

test("a past Done agent action keeps its report after a chat, and reads its last message without one", () => {
  const chatted = retro({ outcome: null, report: { kind: "done", message: "Retro written" }, lastMessage: "Sure, see above" });
  assert.equal(done({ position: 1, results: [{ result: "done", agentId: "retro-1" }] }, [chatted])[1]?.[3], "Retro written");
  assert.equal(done({ position: 1, results: [{ result: "done", agentId: "retro-1" }] }, [retro({ lastMessage: "Retro written" })])[1]?.[3], "Retro written");
});

test("a past Done action keeps its report once its session is archived, without Open session", () => {
  assert.deepEqual(done({ position: 1, results: [{ result: "done", agentId: "retro-1" }] }, [retro({ state: "archived", outcome: { kind: "done", message: "Retro written" } })])[1], ["Retro", "agent", "done", "Retro written", null, false]);
});

test("the current Done action shows the wrap-up's state and session", () => {
  for (const state of ["running", "failed", "held", "needs_you"] as const) {
    assert.deepEqual(done({ state, detail: "why", agentId: "retro-2" })[1], ["Retro", "agent", state, "why", "retro-2", true], state);
  }
});

test("a stopped list stops its current and later actions; a skipped one reads skipped", () => {
  assert.deepEqual(done({ position: 1, state: "stopped", detail: "Not run", results: [{ result: "skipped", agentId: null }] }).map((r) => r[2]), ["done", "skipped", "stopped", "stopped"]);
});

test("a finished list shows every action done; a wrap-up from before results were recorded reads done", () => {
  assert.deepEqual(done({ position: 3, state: "done", results: [{ result: "done", agentId: "retro-1" }, { result: "done", agentId: null }, { result: "done", agentId: null }] }).map((r) => [r[2], r[5]]), [
    ["done", false], ["done", false], ["done", false], ["done", false],
  ]);
  assert.deepEqual(done({ position: 3, state: "done", results: [] }).map((r) => r[2]), ["done", "done", "done", "done"]);
});

test("Done without a wrap-up has no rows", () => {
  assert.deepEqual(taskHooks({ stepId: "done", before: [], agents: [], enteredAt: entered, wrapup: null }), []);
});

// Earlier runs: every session of the hook in this step, from every visit, newest first, apart from the latest run.

test("a hook's earlier runs are its other sessions in the step, newest first, from every visit", () => {
  const qaRow = row([
    session({ agentId: "round-1", state: "finished", startedAt: "2026-10-07T09:00:00.000Z", outcome: { kind: "done", message: "Round 1 video" } }),
    session({ agentId: "round-3", state: "working", startedAt: "2026-10-08T10:05:00.000Z" }),
    session({ agentId: "round-2", state: "archived", startedAt: "2026-10-08T08:00:00.000Z", outcome: { kind: "issues", message: "Pager broken" } }),
    session({ agentId: "build", stepId: "build", startedAt: "2026-10-08T09:30:00.000Z" }),
    session({ agentId: "lint", hook: "Lint", startedAt: "2026-10-08T09:30:00.000Z" }),
  ]);
  assert.equal(qaRow?.agentId, "round-3");
  assert.deepEqual(qaRow?.earlier, [
    { agentId: null, state: "done", detail: "Pager broken", startedAt: "2026-10-08T08:00:00.000Z" },
    { agentId: "round-1", state: "done", detail: "Round 1 video", startedAt: "2026-10-07T09:00:00.000Z" },
  ]);
});

test("a hook not started on this visit is still skipped, with every earlier run under it", () => {
  const qaRow = row([session({ agentId: "round-1", state: "finished", startedAt: "2026-10-08T09:00:00.000Z", outcome: { kind: "done", message: "Round 1 video" } })]);
  assert.deepEqual([qaRow?.state, qaRow?.detail, qaRow?.agentId], ["skipped", "Not started on this visit", null]);
  assert.deepEqual(qaRow?.earlier.map((r) => r.agentId), ["round-1"]);
});

test("a finished session without a report reads its last message as the result, in earlier runs too", () => {
  const qaRow = row([
    session({ agentId: "old", state: "finished", startedAt: "2026-10-08T10:00:01.000Z", lastMessage: "Uploaded round 1." }),
    session({ agentId: "new", state: "finished", startedAt: "2026-10-08T10:05:00.000Z", lastMessage: "Here is the video." }),
  ]);
  assert.deepEqual([qaRow?.state, qaRow?.detail], ["done", "Here is the video."]);
  assert.equal(qaRow?.earlier[0]?.detail, "Uploaded round 1.");
});

test("Done's actions have no earlier runs", () => {
  assert.ok(taskHooks({ stepId: "done", before: [], agents: [], enteredAt: entered, wrapup: { actions: [{ kind: "archive-workspace" }], position: 0, state: "running", detail: null, agentId: null, results: [] } }).every((r) => r.earlier.length === 0));
});

test("Request changes after a failed hook starts from its name and report, or a script's last lines; nothing otherwise", () => {
  const view = (over: Partial<WrapupView>): WrapupView => ({ position: 1, total: 1, name: "Lint", kind: "command", state: "failed", detail: "exit 1", agentId: null, run: null, ...over });
  const run = { id: "dpl_1", kind: "action" as const, state: "failed" as const, command: "npm run lint", startedAt: "", finishedAt: "", exitCode: 1, reason: null, outputTail: "src/a.ts: 2 problems" };
  assert.equal(hookFailurePrefill(view({ run }), null), "Lint failed (exit 1):\n\n```\nsrc/a.ts: 2 problems\n```\n");
  assert.equal(hookFailurePrefill(view({ kind: "agent", name: "Look", state: "needs_you", detail: "the agent reported issues" }), "The pager is off by one.\nAnd the footer."), "Look reported:\n\n> The pager is off by one.\n> And the footer.\n");
  assert.equal(hookFailurePrefill(view({ kind: "agent", name: "Look", state: "failed", detail: "the agent failed: rate limited" }), null), "Look failed: the agent failed: rate limited\n");
  assert.equal(hookFailurePrefill(view({ state: "running" }), null), null);
  assert.equal(hookFailurePrefill(null, null), null);
});
