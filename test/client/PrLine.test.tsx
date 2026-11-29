import { test } from "node:test";
import assert from "node:assert/strict";
import { PrLine } from "../../client/task-sections.tsx";
import { taskRefreshPrRpc } from "../../shared/rpc.ts";
import type { Snapshot } from "../../shared/snapshot.ts";
import { THEME, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

const HINT = "Look up the task's PR on GitHub now";

test("the page keeps its refresh for a task with a worktree and no PR, the only way to find a hand-opened PR (decision 27)", async () => {
  const task = taskView({ workspaceId: "wks_1" });
  const { calls } = renderWithClient(<PrLine task={task} theme={THEME} icon />, { rpc: [on(taskRefreshPrRpc, () => ({ task, error: null }))] });
  fireEvent.click(screen.getByLabelText(HINT));
  await waitFor(() => assert.ok(calls.some((c) => c.method === taskRefreshPrRpc.name)));
});

test("a task without a worktree has no PR line on the page", () => {
  renderWithClient(<PrLine task={taskView({ trackId: "research" })} theme={THEME} icon />);
  assert.ok(!screen.queryByLabelText(HINT));
});

/** The size is two texts, so the lines can be coloured. */
const sized = () => !!screen.queryByText("+446") && !!screen.queryByText("−69");

const SIZE = { files: 17, additions: 446, deletions: 69 };
const PR = { number: 42, url: "https://github.com/o/r/pull/42", state: "open" as const };
const SNAPSHOT: Snapshot = { at: "2026-10-01T10:00:00.000Z", branch: "b", head: "abc", base: "main", pr: null, diff: { files: 1, additions: 1, deletions: 1 }, notes: [] };

test("the page shows the PR's size without its file count, so the line fits a narrow panel", () => {
  renderWithClient(<PrLine task={taskView({ workspaceId: "wks_1", pr: PR, prSize: SIZE })} theme={THEME} icon />);
  assert.ok(sized());
  assert.ok(!screen.queryByText(/files?$/));
});

test("a merged PR keeps its size once the worktree is gone", () => {
  renderWithClient(<PrLine task={taskView({ workspaceId: null, pr: { ...PR, state: "merged" }, prSize: SIZE })} theme={THEME} icon />);
  assert.ok(sized());
});

test("an open PR with no size looked up yet shows none", () => {
  renderWithClient(<PrLine task={taskView({ workspaceId: "wks_1", pr: PR })} theme={THEME} icon />);
  assert.ok(!screen.queryByText(/^\+\d+$/));
});

test("in Done, the Delivered snapshot's size isn't repeated", () => {
  renderWithClient(<PrLine task={taskView({ stepId: "done", workspaceId: null, pr: PR, prSize: SIZE })} theme={THEME} icon snapshot={SNAPSHOT} />);
  assert.ok(!screen.queryByText("+446"));
});

test("in Done, a snapshot without a diff leaves the PR's size showing", () => {
  renderWithClient(<PrLine task={taskView({ stepId: "done", workspaceId: null, pr: PR, prSize: SIZE })} theme={THEME} icon snapshot={{ ...SNAPSHOT, diff: null }} />);
  assert.ok(sized());
});

test("the added lines are green and the removed ones red", () => {
  renderWithClient(<PrLine task={taskView({ workspaceId: "wks_1", pr: PR, prSize: SIZE })} theme={THEME} icon />);
  const color = (text: string) => (screen.getByText(text) as unknown as { style: { color: string } }).style.color;
  assert.ok(color("+446") !== color("−69"));
});

const CHIP = "Conflicts with main";

test("the page marks a PR that conflicts with its base with a short chip, the same in every step, a draft too", () => {
  for (const stepId of ["build", "test"]) {
    for (const icon of [true, false]) {
      const { unmount } = renderWithClient(<PrLine task={taskView({ stepId, workspaceId: "wks_1", pr: { ...PR, state: "draft" }, prConflictsWith: "main" })} theme={THEME} icon={icon} />);
      assert.ok(screen.getByLabelText(CHIP), `${stepId}, icon ${icon}`);
      assert.ok(screen.getByText("Conflicts"));
      unmount();
    }
  }
});

test("the PR line only reports: it offers no rebase, in a human step either", () => {
  renderWithClient(<PrLine task={taskView({ stepId: "test", workspaceId: "wks_1", pr: PR, prConflictsWith: "main" })} theme={THEME} icon />);
  assert.ok(screen.getByLabelText(CHIP));
  assert.ok(!screen.queryByText(/rebase/));
});

test("the page shows no PR conflicts in Done, on a merged PR, or without conflicts", () => {
  for (const task of [
    taskView({ stepId: "done", workspaceId: "wks_1", pr: PR, prConflictsWith: "main" }),
    taskView({ stepId: "build", workspaceId: "wks_1", pr: { ...PR, state: "merged" }, prConflictsWith: "main" }),
    taskView({ stepId: "build", workspaceId: "wks_1", pr: PR, prConflictsWith: null }),
  ]) {
    const { unmount } = renderWithClient(<PrLine task={task} theme={THEME} icon />);
    assert.ok(!screen.queryByLabelText(CHIP));
    unmount();
  }
});

test("while the PR conflicts, the page's PR chip leaves out \"open\", so the line fits a narrow panel; a draft keeps its state", () => {
  const states = (task: Parameters<typeof taskView>[0]) => {
    const { unmount } = renderWithClient(<PrLine task={taskView({ stepId: "test", workspaceId: "wks_1", pr: PR, ...task })} theme={THEME} icon />);
    const shown = { open: !!screen.queryByText("open"), draft: !!screen.queryByText("draft"), label: !!screen.queryByLabelText(/PR #42 · (ready|draft), open on GitHub/) };
    unmount();
    return shown;
  };
  assert.deepEqual(states({ prConflictsWith: "main" }), { open: false, draft: false, label: true });
  assert.deepEqual(states({ prConflictsWith: null }), { open: true, draft: false, label: true });
  assert.deepEqual(states({ pr: { ...PR, state: "draft" }, prConflictsWith: "main" }), { open: false, draft: true, label: true });
});
