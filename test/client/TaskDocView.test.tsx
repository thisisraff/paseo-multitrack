import { test } from "node:test";
import assert from "node:assert/strict";
import { latestReport, TaskDocView } from "../../client/doc/TaskDocView.tsx";
import { taskGetRpc, taskToggleCheckboxRpc, type TaskAgentView } from "../../shared/rpc.ts";
import { THEME, taskView } from "./fixtures.ts";
import { act, fireEvent, on, renderWithClient, screen } from "./render.tsx";

const questions = [{ text: "Which DB?", recommended: "Postgres", options: [] }];

test("the latest report carries the pending questions, even without an intro", () => {
  const task = taskView({ ball: { state: "needs_me", reason: "Agent asked a question", since: null, message: null, questions, replyTo: null } });
  assert.deepEqual(latestReport(task, []), { message: "", questions, label: "Agent asked a question" });
});

test("without a message on the ball, the latest report is the newest agent report, with its questions, kept after a chat", () => {
  const agent: TaskAgentView = {
    agentId: "a1", stepId: "define", role: "step", hook: null, title: "Define", state: "working",
    stateAt: new Date().toISOString(), startedAt: new Date().toISOString(), lastMessage: null,
    outcome: { kind: "question", message: "", questions }, report: { kind: "question", message: "", questions }, reportAt: new Date().toISOString(),
  };
  const report = latestReport(taskView({}), [agent]);
  assert.deepEqual([report?.message, report?.questions], ["", questions]);
  assert.match(report!.label, /^Define reported question/);
  const old = latestReport(taskView({}), [{ ...agent, outcome: null, report: { kind: "done", message: "Plan" } }]);
  assert.deepEqual([old?.message, old?.questions], ["Plan", []]);
});

test("the latest report is the newest report, not the session you chatted with last", () => {
  const base = { stepId: "build", role: "step", hook: null, state: "finished", startedAt: "2026-10-01T10:00:00.000Z", lastMessage: null, outcome: null } as const;
  const chatted: TaskAgentView = { ...base, agentId: "a", title: "A", stateAt: "2026-10-01T12:00:00.000Z", report: { kind: "done", message: "Old" }, reportAt: "2026-10-01T10:00:00.000Z" };
  const later: TaskAgentView = { ...base, agentId: "b", title: "B", stateAt: "2026-10-01T11:00:00.000Z", report: { kind: "done", message: "New" }, reportAt: "2026-10-01T11:00:00.000Z" };
  assert.equal(latestReport(taskView({}), [chatted, later])?.message, "New");
});

test("a filed follow-up under the latest report opens its task", async () => {
  const opened: string[] = [];
  const task = taskView({ id: "tsk_1", ball: { state: "needs_me", reason: "Build reported done", since: null, message: "Built it.", questions: [], replyTo: null } });
  const filed = {
    id: 8, agentId: "a1", reportedAt: "2026-10-02T10:00:00.000Z", title: "Tidy logs", description: "Why.", trackId: null,
    state: "filed" as const, filedTaskId: "tsk_20", filedTaskKey: "FEAT-20", filedOpenable: true,
  };
  const caps = { compact: false, web: true, canOpenFiles: false, canPickFiles: false, canPlayVideo: false } as Parameters<typeof TaskDocView>[0]["caps"];
  renderWithClient(<TaskDocView taskId="tsk_1" theme={THEME} caps={caps} tab="report" onOpenTask={(id) => opened.push(id)} />, {
    rpc: [on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [filed] }))],
  });
  fireEvent.click(await screen.findByLabelText("1 filed or dismissed"));
  fireEvent.click(screen.getByLabelText("Filed FEAT-20"));
  assert.deepEqual(opened, ["tsk_20"]);
});

test("Definition and Latest report sit in a tab list, the shown one selected", async () => {
  const task = taskView({ ball: { state: "needs_me", reason: "Ready for review", since: null, message: "All done.", questions: [], replyTo: null } });
  const caps = { compact: false, web: true, canOpenFiles: false, canPickFiles: false, canPlayVideo: false } as Parameters<typeof TaskDocView>[0]["caps"];
  renderWithClient(<TaskDocView taskId="tsk_1" theme={THEME} caps={caps} />, {
    rpc: [on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }))],
  });
  assert.ok(await screen.findByRole("tablist"));
  const tabs = screen.getAllByRole("tab").map((t) => (t as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-selected"));
  assert.equal(tabs.filter((selected) => selected === "true").length, 1);
});

test("the Task panel's Definition sub-view opens the editor on its Preview tab, a click on the preview switches to Write, and its Back asks before it drops a draft", async () => {
  const task = taskView({ id: "tsk_1", key: "FEAT-1", description: "Do it." });
  const caps = { compact: false, web: true, canOpenFiles: false, canPickFiles: false, canPlayVideo: false } as Parameters<typeof TaskDocView>[0]["caps"];
  let back = 0;
  renderWithClient(<TaskDocView taskId="tsk_1" theme={THEME} caps={caps} subView onBack={() => back++} />, {
    rpc: [on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }))],
  });
  const title = await screen.findByLabelText("Title");
  const selected = (name: string) => (screen.getByRole("tab", { name }) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-selected");
  assert.ok(selected("Preview") === "true", "opens on Preview");
  fireEvent.click(screen.getByText("Do it."));
  assert.ok(screen.getByLabelText("Definition (markdown)"));
  fireEvent.change(title, { target: { value: "Changed" } });
  assert.ok(screen.getByLabelText("History"), "History sits in the header");
  fireEvent.click(screen.getByLabelText("Back to FEAT-1"));
  assert.ok(await screen.findByText("Discard your edits?"));
  assert.equal(back, 0, "the draft isn't dropped without asking");
});

test("a failed poll keeps the definition draft, with the error inline", async () => {
  const task = taskView({ id: "tsk_1", key: "FEAT-1", description: "Do it." });
  const caps = { compact: false, web: true, canOpenFiles: false, canPickFiles: false, canPlayVideo: false } as Parameters<typeof TaskDocView>[0]["caps"];
  let fail = false;
  const { client } = renderWithClient(<TaskDocView taskId="tsk_1" theme={THEME} caps={caps} subView onBack={() => undefined} />, {
    rpc: [on(taskGetRpc, () => {
      if (fail) throw new Error("daemon restarting");
      return { task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] };
    })],
  });
  fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Changed" } });
  fail = true;
  await act(() => client.refetchQueries().catch(() => undefined));
  assert.ok(await screen.findByText("daemon restarting"));
  assert.ok((screen.getByLabelText("Title") as unknown as { value: string }).value === "Changed");
});

test("on the doc screen, clicking the rendered definition opens the editor, and ticking a box still only ticks it", async () => {
  const task = taskView({ id: "tsk_1", key: "FEAT-1", description: "Do it.\n\n- [ ] Step one" });
  const caps = { compact: false, web: true, canOpenFiles: false, canPickFiles: false, canPlayVideo: false } as Parameters<typeof TaskDocView>[0]["caps"];
  const toggled: number[] = [];
  renderWithClient(<TaskDocView taskId="tsk_1" theme={THEME} caps={caps} />, {
    rpc: [
      on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
      on(taskToggleCheckboxRpc, ({ index }) => (toggled.push(index), { task })),
    ],
  });
  fireEvent.click(await screen.findByRole("checkbox"));
  await act(async () => {});
  assert.deepEqual(toggled, [0]);
  assert.ok(!screen.queryByLabelText("Title"), "ticking a box doesn't open the editor");
  fireEvent.click(screen.getByText("Do it."));
  assert.ok(await screen.findByLabelText("Title"));
});

test("on the doc screen, a click that ends a text selection leaves the definition rendered", async () => {
  const task = taskView({ id: "tsk_1", key: "FEAT-1", description: "Do it." });
  const caps = { compact: false, web: true, canOpenFiles: false, canPickFiles: false, canPlayVideo: false } as Parameters<typeof TaskDocView>[0]["caps"];
  renderWithClient(<TaskDocView taskId="tsk_1" theme={THEME} caps={caps} />, {
    rpc: [on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }))],
  });
  const text = await screen.findByText("Do it.");
  const selection = (globalThis as unknown as { getSelection(): { selectAllChildren(node: unknown): void; removeAllRanges(): void } }).getSelection();
  selection.selectAllChildren(text);
  fireEvent.click(text);
  selection.removeAllRanges();
  await act(async () => {});
  assert.ok(!screen.queryByLabelText("Title"));
});

test("on the doc screen, clicking a link that opens nothing leaves the definition rendered", async () => {
  const task = taskView({ id: "tsk_1", key: "FEAT-1", description: "See [the notes](notes.md)." });
  const caps = { compact: false, web: true, canOpenFiles: false, canPickFiles: false, canPlayVideo: false } as Parameters<typeof TaskDocView>[0]["caps"];
  renderWithClient(<TaskDocView taskId="tsk_1" theme={THEME} caps={caps} />, {
    rpc: [on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }))],
  });
  fireEvent.click(await screen.findByText("the notes"));
  await act(async () => {});
  assert.ok(!screen.queryByLabelText("Title"));
});
