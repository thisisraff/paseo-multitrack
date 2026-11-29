import { test } from "node:test";
import assert from "node:assert/strict";
import { ScriptStep } from "../../client/ScriptStep.tsx";
import { deployStopRpc, scriptOutputRpc, taskStartSessionRpc, type TaskView } from "../../shared/rpc.ts";
import { THEME, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

// A script step's Your move (FEAT-390): its live output and Stop while it runs, its output's tail and Retry after.

const run = (over: Partial<NonNullable<TaskView["deploy"]>>): NonNullable<TaskView["deploy"]> => ({ id: "dpl_1", kind: "script", state: "running", command: "npm test", startedAt: "2026-11-11T00:00:00.000Z", finishedAt: null, exitCode: null, reason: null, outputTail: null, ...over });

test("while it runs, the output so far shows, and Stop stops it", async () => {
  const task = taskView({ stepId: "tests", deploy: run({}) });
  const { calls } = renderWithClient(<ScriptStep task={task} theme={THEME} onChanged={() => {}} />, {
    rpc: [on(scriptOutputRpc, () => ({ output: "ok 1 parses\n" })), on(deployStopRpc, () => ({ task }))],
  });
  assert.ok(await screen.findByText(/ok 1 parses/));
  fireEvent.click(screen.getByLabelText("Stop"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "deploy.stop")));
});

test("after a failure, its output's tail shows with Retry, and nothing is polled", async () => {
  const task = taskView({ stepId: "tests", deploy: run({ state: "failed", exitCode: 1, outputTail: "not ok 2 imports" }) });
  const { calls } = renderWithClient(<ScriptStep task={task} theme={THEME} onChanged={() => {}} />, { rpc: [on(taskStartSessionRpc, () => ({ task, agentId: null, workspaceId: null }))] });
  assert.ok(await screen.findByText(/not ok 2 imports/));
  fireEvent.click(screen.getByLabelText("Retry"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.start-session")));
  assert.ok(!calls.some((c) => c.method === "script.output"));
});

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

test("a long tail shows its last 7 lines under a note that earlier lines are hidden, each on one line, with Retry right under them; Show more opens the full page instead of growing the box", async () => {
  const task = taskView({ stepId: "tests", deploy: run({ state: "failed", exitCode: 1, outputTail: lines(200) }) });
  const opened: string[] = [];
  renderWithClient(<ScriptStep task={task} theme={THEME} onChanged={() => {}} onShowMore={() => opened.push("output")} />);
  assert.ok(await screen.findByText("line 200"));
  assert.ok(screen.getByText("line 194"));
  assert.ok(!screen.queryByText("line 193"));
  assert.ok(screen.getByText("…prior output truncated…"));
  assert.ok(screen.getByLabelText("Retry"));
  // Cut at the panel's width rather than wrapped: one line each.
  const { getComputedStyle } = globalThis as unknown as { getComputedStyle(node: unknown): { whiteSpace: string } };
  assert.equal(getComputedStyle(screen.getByText("line 200")).whiteSpace, "nowrap");
  fireEvent.click(screen.getByText("Show more"));
  assert.deepEqual(opened, ["output"]);
  assert.ok(!screen.queryByText("line 1"), "the box stays as it was");
});

test("a short tail has no Show more", async () => {
  renderWithClient(<ScriptStep task={taskView({ stepId: "tests", deploy: run({ state: "failed", exitCode: 1, outputTail: lines(5) }) })} theme={THEME} onChanged={() => {}} onShowMore={() => {}} />);
  assert.ok(await screen.findByText("line 5"));
  assert.ok(!screen.queryByText("Show more"));
  assert.ok(!screen.queryByText("…prior output truncated…"));
});
