import { test } from "node:test";
import assert from "node:assert/strict";
import { TaskCard } from "../../client/TaskCard.tsx";
import { boardGetRpc, taskDoneActionsRpc, type TaskView } from "../../shared/rpc.ts";
import { THEME, board, doneTask, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor, within } from "./render.tsx";

const waiting = (overrides: Partial<TaskView> = {}) =>
  taskView({
    id: "tsk_7",
    title: "Ship the board",
    stepId: "plan",
    gate: "approval",
    ball: { state: "needs_me", reason: "Plan ready for approval", since: null, message: null, questions: [], replyTo: null },
    ...overrides,
  });

test("done and backlog cards hide the status line", () => {
  for (const state of ["done", "backlog"] as const) {
    const task = taskView({ title: `A ${state} task`, ball: { state, reason: `Reason ${state}`, since: null, message: null, questions: [], replyTo: null } });
    const { unmount } = renderWithClient(<TaskCard task={task} theme={THEME} onPress={() => {}} />);
    assert.ok(screen.getByText(`A ${state} task`));
    assert.ok(!screen.queryByText(`Reason ${state}`));
    unmount();
  }
});

test("pressing the card calls onPress", () => {
  let pressed = 0;
  renderWithClient(<TaskCard task={waiting({ gate: null })} theme={THEME} onPress={() => pressed++} />);
  fireEvent.click(screen.getByLabelText("Ship the board, Plan ready for approval"));
  assert.equal(pressed, 1);
});

test("every card shows its task key", () => {
  renderWithClient(<TaskCard task={taskView({ key: "BUG-12" })} theme={THEME} showProject={false} onPress={() => {}} />);
  assert.ok(screen.queryByText("BUG-12"));
});

test("a lane card shows no message preview and no actions: Needs you has them", () => {
  const ball = { state: "needs_me" as const, reason: "Agent finished, your turn", since: null, message: "Implemented the **retry**.", questions: [{ text: "Which DB?", recommended: null, options: [] }], replyTo: null };
  renderWithClient(<TaskCard task={waiting({ ball })} theme={THEME} onPress={() => {}} />);
  assert.ok(screen.getByText("Agent finished, your turn"));
  assert.ok(!screen.queryByText(/Implemented/));
  assert.ok(!screen.queryByText(/Which DB/));
  assert.ok(!screen.queryByLabelText("Approve"));
});

const doneActionCalls = (calls: { method: string; input: unknown }[]) => calls.filter((c) => c.method === "task.done-actions").map((c) => c.input);

test("a failed action's card shows a warning icon with what failed, Retry and Skip", async () => {
  const task = doneTask({ state: "failed", detail: "worktree is locked" });
  const { calls } = renderWithClient(<TaskCard task={task} theme={THEME} onPress={() => {}} />, {
    rpc: [on(taskDoneActionsRpc, () => ({ task })), on(boardGetRpc, () => board([task]))],
  });
  fireEvent.click(screen.getByLabelText("Archive the workspace failed: worktree is locked"));
  assert.ok(screen.getByText("Archive the workspace failed: worktree is locked"));
  fireEvent.click(screen.getByLabelText("Retry"));
  await waitFor(() => assert.deepEqual(doneActionCalls(calls), [{ id: "tsk_9", op: "retry" }]));
  fireEvent.click(screen.getByLabelText("Skip"));
  await waitFor(() => assert.deepEqual(doneActionCalls(calls), [{ id: "tsk_9", op: "retry" }, { id: "tsk_9", op: "skip" }]));
});

test("off Done, a failed hook's card shows what failed, with Retry and Skip", async () => {
  const task = doneTask({ state: "failed", name: "Lint", kind: "command", position: 1, total: 1, detail: "exit 1" }, { stepId: "build" });
  const { calls } = renderWithClient(<TaskCard task={task} theme={THEME} onPress={() => {}} />, {
    rpc: [on(taskDoneActionsRpc, () => ({ task })), on(boardGetRpc, () => board([task]))],
  });
  fireEvent.click(screen.getByLabelText("Lint failed: exit 1"));
  assert.ok(screen.getByText("Lint failed: exit 1"));
  fireEvent.click(screen.getByLabelText("Skip"));
  await waitFor(() => assert.deepEqual(doneActionCalls(calls), [{ id: "tsk_9", op: "skip" }]));
});

test("a running, finished or stopped list puts no buttons on the card", () => {
  for (const state of ["running", "done", "stopped"] as const) {
    const { unmount } = renderWithClient(<TaskCard task={doneTask({ state })} theme={THEME} onPress={() => {}} />);
    assert.ok(!screen.queryByLabelText("Skip"), state);
    assert.ok(!screen.queryByLabelText("Retry"), state);
    unmount();
  }
});

test("an archived card says so, and only then", () => {
  const { unmount } = renderWithClient(<TaskCard task={waiting({ archivedAt: "2026-10-02T10:00:00.000Z" })} theme={THEME} onPress={() => {}} />);
  assert.ok(screen.getByText("Archived"));
  unmount();
  renderWithClient(<TaskCard task={waiting()} theme={THEME} onPress={() => {}} />);
  assert.ok(!screen.queryByText("Archived"));
});

test("a long reason truncates on its own: the time is a text of its own beside it", () => {
  const ball = { state: "needs_me" as const, reason: "Agent finished a very long turn and has a lot to say about it", since: "2026-10-01T09:00:00.000Z", message: null, questions: [], replyTo: null };
  renderWithClient(<TaskCard task={waiting({ ball })} theme={THEME} onPress={() => {}} />);
  const reason = screen.getByText(ball.reason);
  assert.ok(!within(reason).queryByText(/^· /));
  assert.ok(screen.getByText(/^· /));
});

test("the ⋯ and a right-click open the card's menu, not the card", () => {
  let pressed = 0;
  let menus = 0;
  renderWithClient(<TaskCard task={waiting()} theme={THEME} onPress={() => pressed++} onMenu={() => menus++} />);
  fireEvent.click(screen.getByLabelText("Actions for Ship the board"));
  fireEvent.contextMenu(screen.getByText("Ship the board"));
  assert.equal(menus, 2);
  assert.equal(pressed, 0);
});

test("no button sits inside another, the ⋯ and a failed action's buttons included", () => {
  const task = doneTask({ state: "failed", detail: "worktree is locked" });
  renderWithClient(<TaskCard task={task} theme={THEME} onPress={() => {}} onMenu={() => {}} />, { rpc: [on(boardGetRpc, () => board([task]))] });
  assert.ok(screen.getByLabelText("Retry"));
  // React warns about it only once per process, so the DOM is checked instead of the log.
  const doc = globalThis as unknown as { document: { querySelectorAll(selector: string): { length: number } } };
  assert.equal(doc.document.querySelectorAll("button button").length, 0);
});

test("a card flashes only while it's told to", () => {
  const { rerender } = renderWithClient(<TaskCard task={waiting()} theme={THEME} onPress={() => {}} />);
  assert.ok(!screen.queryByTestId("card-flash"));
  rerender(<TaskCard task={waiting()} theme={THEME} flash onPress={() => {}} />);
  assert.ok(screen.queryByTestId("card-flash"));
});

test("a card shows how many suggested follow-ups are open, Done cards too, and nothing at 0", () => {
  const done = { state: "done" as const, reason: "Done", since: null, message: null, questions: [], replyTo: null };
  const { unmount } = renderWithClient(<TaskCard task={taskView({ title: "Shipped", ball: done, suggestedCount: 2 })} theme={THEME} onPress={() => {}} />);
  assert.ok(screen.getByText("2 suggested"));
  unmount();
  renderWithClient(<TaskCard task={taskView({ title: "Shipped", ball: done })} theme={THEME} onPress={() => {}} />);
  assert.ok(!screen.queryByText(/suggested/));
});

const PR = { number: 122, url: "https://github.com/o/r/pull/122", state: "open" as const };
const SIZE = { files: 17, additions: 446, deletions: 69 };

test("the card shows the PR's size beside the chip, with no file count", () => {
  renderWithClient(<TaskCard task={taskView({ pr: PR, prSize: SIZE })} theme={THEME} onPress={() => {}} />);
  assert.ok(screen.getByText("+446 −69"));
  assert.ok(!screen.queryByText(/files/));
});

test("a merged PR's Done card keeps its size", () => {
  const ball = { state: "done" as const, reason: "Done", since: null, message: null, questions: [], replyTo: null };
  renderWithClient(<TaskCard task={taskView({ stepId: "done", ball, pr: { ...PR, state: "merged" }, prSize: SIZE })} theme={THEME} onPress={() => {}} />);
  assert.ok(screen.getByText("+446 −69"));
});

test("a card whose PR has no size looked up yet shows only the chip", () => {
  renderWithClient(<TaskCard task={taskView({ pr: PR })} theme={THEME} onPress={() => {}} />);
  assert.ok(!screen.queryByText(/\+\d+ −\d+/));
});

test("the card says the PR conflicts with its base, beside the size", () => {
  renderWithClient(<TaskCard task={taskView({ workspaceId: "wks_1", stepId: "build", pr: PR, prSize: SIZE, prConflictsWith: "main" })} theme={THEME} onPress={() => {}} />);
  assert.ok(screen.queryByLabelText("Conflicts with main"));
  assert.ok(screen.getByText("Conflicts"));
});

test("the card shows no PR conflicts when the PR merges cleanly, or once the board stops keeping it fresh", () => {
  const done = { state: "done" as const, reason: "Done", since: null, message: null, questions: [], replyTo: null };
  const cases = [
    taskView({ workspaceId: "wks_1", stepId: "build", pr: PR, prConflictsWith: null }),
    taskView({ workspaceId: "wks_1", stepId: "done", ball: done, pr: PR, prConflictsWith: "main" }),
    taskView({ workspaceId: "wks_1", stepId: "build", pr: { ...PR, state: "merged" }, prConflictsWith: "main" }),
    taskView({ workspaceId: "wks_1", stepId: "build", pr: { ...PR, state: "closed" }, prConflictsWith: "main" }),
    taskView({ workspaceId: "wks_1", stepId: "build", pr: PR, prConflictsWith: "main", archivedAt: "2026-10-02T10:00:00.000Z" }),
  ];
  for (const task of cases) {
    const { unmount } = renderWithClient(<TaskCard task={task} theme={THEME} onPress={() => {}} />);
    assert.ok(!screen.queryByText("Conflicts"));
    unmount();
  }
});
