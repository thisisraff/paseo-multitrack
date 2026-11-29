import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { movedMessage, ownMove, useStepFlashes } from "../../client/acknowledge.ts";
import { useBoard } from "../../client/hooks.ts";
import { useDropMove } from "../../client/TrackBoard.tsx";
import { boardGetRpc, taskMoveRpc, type CardView } from "../../shared/rpc.ts";
import { board, card, taskView } from "./fixtures.ts";
import { resetToasts, toasts } from "./fake-plugin/react-native.tsx";
import { act, on, renderHookWithClient, waitFor } from "./render.tsx";
import { builtinTracks } from "../fixtures/templates.ts";

const task = card({ id: "tsk_1", trackId: "feature", stepId: "plan" });

function renderDrop(moved: Promise<unknown>) {
  resetToasts();
  return renderHookWithClient(() => ({ board: useBoard(), move: useDropMove() }), {
    rpc: [on(boardGetRpc, () => board([task])), on(taskMoveRpc, async () => ({ task: taskView({ id: "tsk_1", ...(await moved as object) }) }))],
  });
}

const stepOf = (tasks: CardView[] | undefined) => tasks?.find((t) => t.id === "tsk_1")?.stepId;

test("a dropped card sits in its new step before the move answers, and the move says what it started", async () => {
  let answer!: (value: unknown) => void;
  const { result } = renderDrop(new Promise((resolve) => (answer = resolve)));
  await waitFor(() => assert.equal(stepOf(result.current.board.data?.tasks), "plan"));
  act(() => result.current.move.mutate({ task, trackId: "feature", stepId: "build" }));
  await waitFor(() => assert.equal(stepOf(result.current.board.data?.tasks), "build"));
  assert.deepEqual(toasts, []);
  answer({ stepId: "build" });
  await waitFor(() => assert.deepEqual(toasts, ["Moved to Build · Build agent starting"]));
});

test("a move that fails puts the card back and toasts nothing", async () => {
  let fail!: (error: Error) => void;
  const { result } = renderDrop(new Promise((_resolve, reject) => (fail = reject)));
  await waitFor(() => assert.equal(stepOf(result.current.board.data?.tasks), "plan"));
  act(() => result.current.move.mutate({ task, trackId: "feature", stepId: "build" }));
  await waitFor(() => assert.equal(stepOf(result.current.board.data?.tasks), "build"));
  fail(new Error("Deploy running"));
  await waitFor(() => assert.ok(result.current.move.isError));
  assert.equal(stepOf(result.current.board.data?.tasks), "plan");
  assert.deepEqual(toasts, []);
});

test("a move to Done says it cleans up the workspace when Done archives it", () => {
  const feature = builtinTracks.find("feature")!;
  assert.equal(movedMessage(feature, "done", { runAutomation: true, doneActions: true }), "Moved to Done · cleaning up the workspace");
  assert.equal(movedMessage(feature, "build", { runAutomation: false, doneActions: true }), "Moved to Build");
});

test("a card whose step changed between two boards flashes; the first board and your own moves don't", () => {
  // Ids of their own: the drops above count as your moves of tsk_1.
  const at = (stepId: string, id = "tsk_f1") => card({ id, stepId });
  let tasks = [at("plan"), at("plan", "tsk_f2")];
  const { result, rerender } = renderHookWithClient(() => useStepFlashes(tasks));
  assert.equal(result.current.size, 0);
  ownMove("tsk_f2").onMutate();
  ownMove("tsk_f2").onSettled();
  tasks = [at("build"), at("build", "tsk_f2")];
  rerender();
  assert.deepEqual([...result.current], ["tsk_f1"]);
});

test("your move a poll shows before it settles doesn't flash, and an agent's move after it does", () => {
  const at = (stepId: string) => card({ id: "tsk_f3", stepId });
  let tasks = [at("plan")];
  const { result, rerender } = renderHookWithClient(() => useStepFlashes(tasks));
  ownMove("tsk_f3").onMutate();
  tasks = [at("build")];
  rerender();
  assert.equal(result.current.size, 0);
  ownMove("tsk_f3").onSettled();
  tasks = [at("review")];
  rerender();
  assert.deepEqual([...result.current], ["tsk_f3"]);
});

test("your move the board never showed stops hiding an agent's move once it expires", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const at = (stepId: string) => card({ id: "tsk_f4", stepId });
    let tasks = [at("plan")];
    const { result, rerender } = renderHookWithClient(() => useStepFlashes(tasks));
    ownMove("tsk_f4").onMutate();
    ownMove("tsk_f4").onSettled();
    mock.timers.tick(10_000);
    tasks = [at("build")];
    rerender();
    assert.deepEqual([...result.current], ["tsk_f4"]);
  } finally {
    mock.timers.reset();
  }
});
