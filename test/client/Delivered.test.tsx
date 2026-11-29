import { test } from "node:test";
import assert from "node:assert/strict";
import { Delivered, WrapUpMove } from "../../client/Delivered.tsx";
import { hookPrepareRpc, taskCleanupRpc, taskDoneActionsRpc, type DeployRunView } from "../../shared/rpc.ts";
import { THEME, doneTask } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

const run = (over: Partial<DeployRunView> = {}): DeployRunView => ({
  id: "dpl_1",
  kind: "action",
  state: "failed",
  command: "npm run changelog",
  startedAt: "2026-10-08T10:00:00.000Z",
  finishedAt: "2026-10-08T10:01:00.000Z",
  exitCode: 3,
  reason: null,
  outputTail: "npm ERR! missing script: changelog",
  ...over,
});

const changelog = { kind: "command" as const, name: "Changelog", position: 2, total: 3 };

test("a failed or running list without a snapshot shows no Delivered section: the hook list has its actions", () => {
  renderWithClient(<Delivered task={doneTask({ ...changelog, state: "failed", detail: "exit 3", run: run() })} snapshot={null} theme={THEME} />);
  assert.ok(!screen.queryByText("Delivered"));
  assert.ok(!screen.queryByText("Changelog failed: exit 3"));
  assert.ok(!screen.queryByText("npm ERR! missing script: changelog"));
  assert.ok(!screen.queryByRole("button"));
});

test("a finished list that kept the workspace says so", async () => {
  renderWithClient(<Delivered task={doneTask({ state: "done", kind: "archive-sessions", name: "Archive the sessions" })} snapshot={null} theme={THEME} />);
  assert.ok(await screen.findByText("Workspace kept"));
  assert.ok(!screen.queryByRole("button"), "Done's buttons are in Your move");
});

test("Delivered keeps the file count the PR line drops: it records what was delivered", () => {
  const snapshot = { at: "2026-10-01T10:00:00.000Z", branch: "b", head: "abc", base: "main", pr: null, diff: { files: 4, additions: 57, deletions: 12 }, notes: [] };
  renderWithClient(<Delivered task={doneTask({ state: "done", kind: "archive-sessions", name: "Archive the sessions" })} snapshot={snapshot} theme={THEME} />);
  assert.ok(screen.getByText("4 files"));
  assert.ok(screen.getByText("+57"));
  assert.ok(screen.getByText("−12"));
});

// Your move's wrap-up (decision 57): the buttons moved out of the hook row.

const ops = (calls: { method: string; input: unknown }[]) => calls.filter((c) => c.method === "task.done-actions").map((c) => c.input);
const renderMove = (task: ReturnType<typeof doneTask>) =>
  renderWithClient(<WrapUpMove task={task} theme={THEME} />, { rpc: [on(taskDoneActionsRpc, () => ({ task })), on(taskCleanupRpc, () => ({ task }))] });

test("a failed action shows its output's tail, Retry wrap-up and Skip this action; Retry wrap-up posts retry", async () => {
  const { calls } = renderMove(doneTask({ ...changelog, state: "failed", detail: "exit 3", run: run() }));
  assert.ok(screen.getByText("npm ERR! missing script: changelog"));
  assert.ok(screen.getByLabelText("Skip this action"));
  fireEvent.click(screen.getByLabelText("Retry wrap-up"));
  await waitFor(() => assert.deepEqual(ops(calls), [{ id: "tsk_9", op: "retry" }]));
});

test("a held archive offers Skip this action, and Clean up anyway… forces it after confirming in place", async () => {
  const { calls } = renderMove(doneTask({ state: "held", detail: "3 uncommitted files" }));
  assert.ok(screen.getByLabelText("Skip this action"));
  fireEvent.click(screen.getByLabelText("Clean up anyway…"));
  assert.ok(screen.getByText("Clean up FEAT-1 anyway?"));
  assert.ok(!screen.queryByLabelText("Skip this action"), "the confirmation takes the row's place");
  fireEvent.click(screen.getByLabelText("Clean up"));
  await waitFor(() => assert.deepEqual(ops(calls), [{ id: "tsk_9", op: "force" }]));
});

test("an agent action that needs you offers Skip this action, and no filled Open session", async () => {
  const { calls } = renderMove(doneTask({ kind: "agent", name: "Retro", state: "needs_you", detail: "the agent reported question", agentId: "agent-3" }));
  assert.ok(!screen.queryByLabelText(/Open the session/));
  fireEvent.click(screen.getByLabelText("Skip this action"));
  await waitFor(() => assert.deepEqual(ops(calls), [{ id: "tsk_9", op: "skip" }]));
});

test("a stopped list offers Run remaining actions", async () => {
  const { calls } = renderMove(doneTask({ state: "stopped", detail: "Not run: moved with Done's actions off" }));
  fireEvent.click(screen.getByLabelText("Run remaining actions"));
  await waitFor(() => assert.deepEqual(ops(calls), [{ id: "tsk_9", op: "resume" }]));
});

test("a finished list that kept the workspace offers Clean up anyway…, which cleans up once confirmed", async () => {
  const { calls } = renderMove(doneTask({ state: "done", kind: "archive-sessions", name: "Archive the sessions" }));
  fireEvent.click(screen.getByLabelText("Clean up anyway…"));
  fireEvent.click(screen.getByLabelText("Clean up"));
  await waitFor(() => assert.deepEqual(calls.filter((c) => c.method === "task.cleanup").map((c) => c.input), [{ id: "tsk_9" }]));
});

test("off Done, a failed hook offers Retry and Skip this hook, and never Clean up anyway…", async () => {
  const build = { ...doneTask({ ...changelog, name: "Lint", position: 1, total: 1, state: "failed", detail: "exit 1", run: run({ outputTail: "2 problems" }) }), stepId: "build" };
  const { calls } = renderMove(build);
  assert.ok(screen.getByText("2 problems"));
  assert.ok(screen.getByLabelText("Skip this hook"));
  assert.ok(!screen.queryByLabelText("Clean up anyway…"));
  fireEvent.click(screen.getByLabelText("Retry"));
  await waitFor(() => assert.deepEqual(ops(calls), [{ id: "tsk_9", op: "retry" }]));
});

test("a hook agent waiting on you offers Retry beside Skip this hook", async () => {
  const { calls } = renderMove({ ...doneTask({ kind: "agent", name: "Look", position: 1, total: 1, state: "needs_you", detail: "the agent reported issues", agentId: "agent-3" }), stepId: "build" });
  fireEvent.click(screen.getByLabelText("Retry"));
  await waitFor(() => assert.deepEqual(ops(calls), [{ id: "tsk_9", op: "retry" }]));
});

test("a running in: project script offers Stop Deploy…, which stops it once confirmed", async () => {
  const deploy = { ...doneTask({ kind: "command", name: "Deploy", position: 2, total: 2, state: "running", inProject: true, run: run({ kind: "project", state: "running", exitCode: null, outputTail: null }) }), stepId: "deploy" };
  const { calls } = renderMove(deploy);
  fireEvent.click(screen.getByLabelText("Stop Deploy…"));
  assert.ok(screen.getByText("Stopping may leave it half done: its result is unknown."));
  fireEvent.click(screen.getByLabelText("Stop Deploy"));
  await waitFor(() => assert.deepEqual(ops(calls), [{ id: "tsk_9", op: "stop" }]));
});

test("a running script in the task's worktree offers no Stop", () => {
  renderMove({ ...doneTask({ kind: "command", name: "Lint", position: 1, total: 1, state: "running", run: run({ state: "running", exitCode: null }) }), stepId: "build" });
  assert.ok(!screen.queryByLabelText("Stop Lint…"));
});

// A `confirm: true` script (FEAT-370): Run… shows exactly what runs, and sends exactly what it showed.

const SHOWN = {
  name: "Deploy",
  command: "./ship.sh",
  cwd: "/repo",
  timeoutMinutes: 15,
  env: [{ name: "MULTITRACK_PR_NUMBER", value: "12" }],
  warnings: ["No PR found for this task"],
  waitingFor: null,
};
const waitingToRun = () => ({ ...doneTask({ kind: "command", name: "Deploy", position: 1, total: 2, state: "held", detail: "Waiting for you to run it", confirm: true, inProject: true }), stepId: "deploy" });

test("a script waiting for you offers Run Deploy… and Skip; Run shows the command, where it runs, its limit and values, and sends exactly that", async () => {
  const task = waitingToRun();
  const { calls } = renderWithClient(<WrapUpMove task={task} theme={THEME} />, { rpc: [on(taskDoneActionsRpc, () => ({ task })), on(hookPrepareRpc, () => SHOWN)] });
  assert.ok(screen.getByLabelText("Skip this hook"));
  fireEvent.click(screen.getByLabelText("Run Deploy…"));
  assert.ok(await screen.findByText("./ship.sh"));
  assert.ok(screen.getByText("Runs in /repo, stopped after 15 min."));
  assert.ok(screen.getByText("No PR found for this task"));
  fireEvent.click(screen.getByLabelText("Show its values"));
  assert.ok(screen.getByText("MULTITRACK_PR_NUMBER=12"));
  fireEvent.click(screen.getByLabelText("Run Deploy"));
  const { name: _n, warnings: _w, waitingFor: _f, ...confirmed } = SHOWN;
  await waitFor(() => assert.deepEqual(ops(calls), [{ id: "tsk_9", op: "run", confirmed }]));
});

test("a Run refused because something changed shows the fresh confirmation with why", async () => {
  const task = waitingToRun();
  let prepared = 0;
  renderWithClient(<WrapUpMove task={task} theme={THEME} />, {
    rpc: [
      on(taskDoneActionsRpc, () => { throw new Error("Changed since you confirmed. Confirm again."); }),
      on(hookPrepareRpc, () => (prepared++ === 0 ? SHOWN : { ...SHOWN, command: "./ship.sh --force" })),
    ],
  });
  fireEvent.click(screen.getByLabelText("Run Deploy…"));
  fireEvent.click(await screen.findByLabelText("Run Deploy"));
  assert.ok(await screen.findByText("./ship.sh --force"));
  assert.ok(screen.getByText(/Changed since you confirmed/));
});

test("Run is disabled while another task's script holds the project, which it names", async () => {
  const task = waitingToRun();
  renderWithClient(<WrapUpMove task={task} theme={THEME} />, { rpc: [on(hookPrepareRpc, () => ({ ...SHOWN, waitingFor: { taskId: "tsk_2", key: "FEAT-2", title: "Search" } }))] });
  fireEvent.click(screen.getByLabelText("Run Deploy…"));
  assert.ok(await screen.findByText("Waiting: FEAT-2 Search is running in repo"));
  assert.ok((screen.getByLabelText("Run Deploy") as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true");
});
