import { test } from "node:test";
import assert from "node:assert/strict";
import { InboxRow } from "../../client/InboxRow.tsx";
import { MoveSheet } from "../../client/MoveSheet.tsx";
import { BACKLOG, DONE, type Track } from "../../shared/tracks.ts";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";
import { TEMPLATES } from "./render.tsx";
import { tracksListRpc, deployPrepareRpc, taskApproveRpc, taskCompleteStepRpc, taskGetRpc, taskMoveRpc, type DeployConfirmation, type TaskAgentView, type TaskView } from "../../shared/rpc.ts";
import { THEME, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

const detail = (task: TaskView, agents: TaskAgentView[] = []) => on(taskGetRpc, () => ({ task, agents, events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }));
const working = (stepId: string): TaskAgentView => ({
  agentId: "agt_1",
  stepId,
  role: "step",
  hook: null,
  title: null,
  state: "working",
  stateAt: "2026-10-01T10:00:00.000Z",
  startedAt: "2026-10-01T10:00:00.000Z",
  lastMessage: null,
  outcome: null,
  report: null,
  reportAt: null,
});

// Lets a mutation that was wrongly started reach its RPC before the test checks that it didn't.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function sheet(task: TaskView, rpc: Parameters<typeof renderWithClient>[1] = {}) {
  let closed = 0;
  const result = renderWithClient(<MoveSheet taskId={task.id} theme={THEME} onClose={() => closed++} />, rpc);
  return { ...result, closed: () => closed };
}

test("an open gate offers Approve: one tap approves, and the sheet closes", async () => {
  const task = taskView({ stepId: "define", gate: "approval" });
  const { calls, closed } = sheet(task, { rpc: [detail(task), on(taskApproveRpc, () => ({ task: { ...task, gate: null, stepId: "plan" } }))] });
  fireEvent.click(await screen.findByLabelText("Approve"));
  await waitFor(() => assert.equal(closed(), 1));
  assert.deepEqual(calls.filter((c) => c.method === "task.approve"), [{ method: "task.approve", input: { id: "tsk_1" } }]);
});

test("Tests & QA offers Done with Tests & QA, which completes the step", async () => {
  const task = taskView({ stepId: "test" });
  const { calls, closed } = sheet(task, { rpc: [detail(task), on(taskCompleteStepRpc, () => ({ task: { ...task, stepId: "deploy" } }))] });
  fireEvent.click(await screen.findByLabelText("Done with Tests & QA"));
  await waitFor(() => assert.equal(closed(), 1));
  assert.deepEqual(calls.filter((c) => c.method === "task.complete-step"), [{ method: "task.complete-step", input: { id: "tsk_1" } }]);
});

test("while a deploy script runs in the main checkout, the sheet offers no step action and no steps", async () => {
  const run = { id: "dpl_1", kind: "project" as const, state: "running" as const, command: "./deploy.sh", startedAt: "2026-10-01T10:00:00.000Z", finishedAt: null, exitCode: null, reason: null, outputTail: null };
  const task = taskView({ stepId: "deploy", wrapup: { position: 2, total: 2, name: "Deploy", kind: "command", state: "running", detail: null, agentId: null, run, inProject: true } });
  sheet(task, { rpc: [detail(task)] });
  await screen.findByText(/Deploy running: the task stays in Deploy/);
  assert.ok(!screen.queryByLabelText(/^Done with Deploy/));
  assert.ok(!screen.queryByText("Backlog"));
});

const prepared = (recipe: DeployConfirmation["recipe"]) =>
  on(deployPrepareRpc, () => ({
    recipe,
    projectName: "repo",
    cwd: "/repo",
    command: recipe === "command" ? "./deploy.sh" : null,
    timeoutMinutes: recipe === "command" ? 15 : null,
    env: [],
    warnings: [],
    waitingFor: null,
  }));

test("a Deploy step whose hooks have finished offers Done with Deploy", async () => {
  const task = taskView({ stepId: "deploy" });
  sheet(task, { rpc: [detail(task), prepared("manual")] });
  assert.ok(await screen.findByLabelText("Done with Deploy → Done"));
});

test("Backlog offers Advance to Define, one tap that moves the task", async () => {
  const task = taskView({ stepId: "backlog" });
  const { calls, closed } = sheet(task, { rpc: [detail(task), on(taskMoveRpc, () => ({ task: { ...task, stepId: "define" } }))] });
  fireEvent.click(await screen.findByLabelText("Advance to Define"));
  await waitFor(() => assert.equal(closed(), 1));
  assert.deepEqual(calls.filter((c) => c.method === "task.move"), [
    { method: "task.move", input: { id: "tsk_1", stepId: "define", stopRunning: true, runAutomation: true, doneActions: true } },
  ]);
});

test("picking a step only picks it: its options and Move to <step> show, and nothing moves until that's pressed", async () => {
  const task = taskView({ stepId: "backlog" });
  const { calls, closed } = sheet(task, { rpc: [detail(task), on(taskMoveRpc, () => ({ task: { ...task, stepId: "define" } }))] });
  await screen.findByLabelText("Advance to Define");
  assert.ok(!screen.queryByText(/Start the step's work when moving/));
  fireEvent.click(screen.getByLabelText("Define"));
  await settle();
  assert.equal(calls.filter((c) => c.method === "task.move").length, 0);
  fireEvent.click(screen.getByText(/Start the step's work when moving/));
  fireEvent.click(screen.getByLabelText("Move to Define"));
  await waitFor(() => assert.equal(closed(), 1));
  assert.deepEqual(calls.filter((c) => c.method === "task.move"), [
    { method: "task.move", input: { id: "tsk_1", stepId: "define", stopRunning: true, runAutomation: false, doneActions: true } },
  ]);
});

test("Advance moves with the default options, whatever was changed for a picked step", async () => {
  const task = taskView({ stepId: "backlog" });
  const { calls, closed } = sheet(task, { rpc: [detail(task), on(taskMoveRpc, () => ({ task: { ...task, stepId: "define" } }))] });
  fireEvent.click(await screen.findByLabelText("Build"));
  fireEvent.click(screen.getByText(/Start the step's work when moving/));
  fireEvent.click(screen.getByLabelText("Advance to Define"));
  await waitFor(() => assert.equal(closed(), 1));
  assert.deepEqual(calls.filter((c) => c.method === "task.move"), [
    { method: "task.move", input: { id: "tsk_1", stepId: "define", stopRunning: true, runAutomation: true, doneActions: true } },
  ]);
});

test("the task's own step can't be picked", async () => {
  const task = taskView({ stepId: "build" });
  sheet(task, { rpc: [detail(task)] });
  fireEvent.click(await screen.findByLabelText("Build"));
  assert.ok(!screen.queryByLabelText("Move to Build"));
});

test("a gated step whose agent is working offers no shortcut, only the steps, with Stop the running agent", async () => {
  const task = taskView({ stepId: "plan", ball: { state: "working", reason: "Agent working", since: null, message: null, questions: [], replyTo: null } });
  sheet(task, { rpc: [detail(task, [working("plan")])] });
  fireEvent.click(await screen.findByLabelText("Build"));
  await screen.findByText(/Stop the running agent when moving/);
  assert.ok(!screen.queryByLabelText("Approve"));
  assert.ok(!screen.queryByText(/^Advance to/));
  assert.ok(screen.queryByLabelText("Build"));
});

test("picking a step, then Move to, moves the task there", async () => {
  const task = taskView({ stepId: "build" });
  const { calls, closed } = sheet(task, { rpc: [detail(task), on(taskMoveRpc, () => ({ task: { ...task, stepId: "done" } }))] });
  fireEvent.click(await screen.findByLabelText("Done"));
  fireEvent.click(screen.getByLabelText("Move to Done"));
  await waitFor(() => assert.equal(closed(), 1));
  assert.deepEqual(calls.filter((c) => c.method === "task.move"), [
    { method: "task.move", input: { id: "tsk_1", stepId: "done", stopRunning: true, runAutomation: true, doneActions: true } },
  ]);
});

test("unticking Run Done's actions moves to Done without them", async () => {
  const task = taskView({ stepId: "build" });
  const { calls, closed } = sheet(task, { rpc: [detail(task), on(taskMoveRpc, () => ({ task: { ...task, stepId: "done" } }))] });
  fireEvent.click(await screen.findByLabelText("Done"));
  fireEvent.click(screen.getByText(/Run Done's actions when moving to Done/));
  fireEvent.click(screen.getByLabelText("Move to Done"));
  await waitFor(() => assert.equal(closed(), 1));
  assert.deepEqual(calls.filter((c) => c.method === "task.move"), [
    { method: "task.move", input: { id: "tsk_1", stepId: "done", stopRunning: true, runAutomation: true, doneActions: false } },
  ]);
});

test("a failed move shows its error in the sheet and keeps it open", async () => {
  const task = taskView({ stepId: "build" });
  const { closed } = sheet(task, { rpc: [detail(task), on(taskMoveRpc, () => Promise.reject(new Error("worktree is busy")))] });
  fireEvent.click(await screen.findByLabelText("Review"));
  fireEvent.click(screen.getByLabelText("Move to Review"));
  await screen.findByText("worktree is busy");
  assert.equal(closed(), 0);
});

test("tapping the backdrop closes the sheet", async () => {
  const task = taskView();
  const { closed } = sheet(task, { rpc: [detail(task)] });
  await screen.findByLabelText("Advance to Define");
  fireEvent.click(screen.getAllByLabelText("Close")[0]!);
  assert.equal(closed(), 1);
});

test("while Approve is in flight, the steps wait for it", async () => {
  const task = taskView({ stepId: "define", gate: "approval" });
  const { calls } = sheet(task, { rpc: [detail(task), on(taskApproveRpc, () => new Promise<never>(() => {})), on(taskMoveRpc, () => ({ task }))] });
  fireEvent.click(await screen.findByLabelText("Approve"));
  await screen.findByLabelText("Approving…");
  fireEvent.click(screen.getByLabelText("Build"));
  fireEvent.click(screen.getByLabelText("Move to Build"));
  await settle();
  assert.equal(calls.filter((c) => c.method === "task.move").length, 0);
});

test("while an Approve started from an inbox row is in flight, the sheet's steps and Approve wait for it", async () => {
  const task = taskView({ stepId: "define", gate: "approval", ball: { state: "needs_me", reason: "Plan ready for approval", since: null, message: null, questions: [], replyTo: null } });
  const { calls } = renderWithClient(
    <>
      <InboxRow task={task} theme={THEME} open={false} onOpen={() => {}} onAnswer={() => {}} />
      <MoveSheet taskId={task.id} theme={THEME} onClose={() => {}} />
    </>,
    { rpc: [detail(task), on(taskApproveRpc, () => new Promise<never>(() => {})), on(taskMoveRpc, () => ({ task }))] },
  );
  await waitFor(() => assert.equal(screen.getAllByLabelText("Approve").length, 2));
  fireEvent.click(screen.getAllByLabelText("Approve")[0]!);
  await screen.findByLabelText("Approving…");
  fireEvent.click(screen.getByLabelText("Approve"));
  fireEvent.click(screen.getByLabelText("Build"));
  fireEvent.click(screen.getByLabelText("Move to Build"));
  await settle();
  assert.equal(calls.filter((c) => c.method === "task.approve").length, 1);
  assert.equal(calls.filter((c) => c.method === "task.move").length, 0);
});

test("while a move is in flight, the step action waits for it", async () => {
  const task = taskView({ stepId: "define", gate: "approval" });
  const { calls } = sheet(task, { rpc: [detail(task), on(taskMoveRpc, () => new Promise<never>(() => {})), on(taskApproveRpc, () => ({ task }))] });
  fireEvent.click(await screen.findByLabelText("Build"));
  fireEvent.click(screen.getByLabelText("Move to Build"));
  await waitFor(() => assert.equal(calls.filter((c) => c.method === "task.move").length, 1));
  fireEvent.click(screen.getByLabelText("Approve"));
  await settle();
  assert.equal(calls.filter((c) => c.method === "task.approve").length, 0);
});

test("a stranded task shows its Unknown step as the current one and moves to a real step", async () => {
  const task = taskView({ stepId: "polish" });
  const { calls } = sheet(task, { rpc: [detail(task), on(taskMoveRpc, () => ({ task: { ...task, stepId: "build" } }))] });
  const row = await screen.findByLabelText("Unknown step: polish");
  assert.equal((row as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled"), "true", "the current step, not pickable");
  fireEvent.click(screen.getByLabelText("Build"));
  fireEvent.click(screen.getByLabelText("Move to Build"));
  await waitFor(() => assert.equal(calls.filter((c) => c.method === "task.move").length, 1));
  assert.equal((calls.find((c) => c.method === "task.move")!.input as { stepId: string }).stepId, "build");
});

test("picking another track shows its steps, none current, and moving to one sends the track", async () => {
  const task = taskView({ stepId: "backlog" });
  const { calls, closed } = sheet(task, { rpc: [detail(task), on(taskMoveRpc, () => ({ task: { ...task, trackId: "quick" } }))] });
  fireEvent.click(await screen.findByLabelText("Define"));
  fireEvent.click(screen.getByLabelText("Track: Feature"));
  fireEvent.click(screen.getByLabelText("Quick fix"));
  assert.ok(!screen.queryByLabelText("Define"));
  assert.ok(!screen.queryByLabelText(/^Move to /), "the pick on the other track is cleared");
  // A step action belongs to the task's own track, so it goes while another track is picked.
  assert.ok(!screen.queryByLabelText("Advance to Define"));
  fireEvent.click(screen.getByLabelText("Backlog"));
  fireEvent.click(screen.getByLabelText("Move to Backlog"));
  await waitFor(() => assert.equal(closed(), 1));
  assert.deepEqual(calls.filter((c) => c.method === "task.move"), [
    { method: "task.move", input: { id: "tsk_1", stepId: "backlog", trackId: "quick", stopRunning: true, runAutomation: true, doneActions: true } },
  ]);
});

test("the sheet is a dialog named after its task, and focus moves into it", async () => {
  const task = taskView({ stepId: "build" });
  sheet(task, { rpc: [detail(task)] });
  const dialog = await screen.findByRole("dialog", { name: task.title });
  await waitFor(() => assert.ok((dialog as unknown as { contains(n: unknown): boolean }).contains(dom.document.activeElement)));
});

test("Escape closes the sheet, on web", async () => {
  const task = taskView({ stepId: "build" });
  const { closed } = sheet(task, { rpc: [detail(task)] });
  await screen.findByRole("dialog", { name: task.title });
  dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(closed(), 1);
});

test("a press on the dimmed board closes the sheet", async () => {
  const task = taskView({ stepId: "build" });
  const { closed } = sheet(task, { rpc: [detail(task)] });
  await screen.findByText(task.title);
  fireEvent.click(screen.getAllByLabelText("Close")[1]!);
  assert.equal(closed(), 1);
});

test("the browser's back button closes the sheet", async () => {
  const task = taskView({ stepId: "build" });
  const { closed } = sheet(task, { rpc: [detail(task)] });
  await screen.findByText(task.title);
  (globalThis as unknown as { history: { back(): void } }).history.back();
  await waitFor(() => assert.equal(closed(), 1));
});

test("behind a host router that rewrites the state Back lands on, Back still closes only the menu, then the sheet", async () => {
  // Paseo's router answers every popstate by replacing the state with its own, which drops the overlay's marker.
  const w = globalThis as unknown as { history: { back(): void; replaceState(s: unknown, t: string): void }; addEventListener(t: string, l: () => void): void; removeEventListener(t: string, l: () => void): void };
  const router = () => w.history.replaceState({ id: "route" }, "");
  w.addEventListener("popstate", router);
  try {
    const task = taskView({ stepId: "build" });
    const { closed } = sheet(task, { rpc: [detail(task)] });
    fireEvent.click(await screen.findByLabelText("Track: Feature"));
    await screen.findByLabelText("Quick fix");
    w.history.back();
    await waitFor(() => assert.ok(!screen.queryByLabelText("Quick fix")));
    await waitFor(() => assert.ok(screen.queryByRole("dialog", { name: task.title })));
    assert.equal(closed(), 0, "the sheet stays");
    w.history.back();
    await waitFor(() => assert.equal(closed(), 1));
  } finally {
    w.removeEventListener("popstate", router);
  }
});

test("behind a host router, a menu closed by a pick and then the sheet leave no history entry behind", async () => {
  const w = globalThis as unknown as { history: { back(): void; replaceState(s: unknown, t: string): void }; addEventListener(t: string, l: () => void, capture: boolean): void; removeEventListener(t: string, l: () => void, capture: boolean): void };
  const router = () => w.history.replaceState({ id: "route" }, "");
  // Capture, so it runs before the overlays' listener, as the host's, added first, does.
  w.addEventListener("popstate", router, true);
  const back = w.history.back;
  let backs = 0;
  w.history.back = function (this: unknown) {
    backs++;
    back.call(this);
  };
  try {
    const task = taskView({ stepId: "build" });
    const { unmount } = sheet(task, { rpc: [detail(task)] });
    fireEvent.click(await screen.findByLabelText("Track: Feature"));
    fireEvent.click(await screen.findByLabelText("Quick fix"));
    await waitFor(() => assert.equal(backs, 1));
    await settle();
    unmount();
    assert.equal(backs, 2, "the sheet's cleanup drops its own entry too");
    await settle();
  } finally {
    w.history.back = back;
    w.removeEventListener("popstate", router, true);
  }
});

test("the browser's back button closes only a menu open over the sheet", async () => {
  const task = taskView({ stepId: "build" });
  const { closed } = sheet(task, { rpc: [detail(task)] });
  fireEvent.click(await screen.findByLabelText("Track: Feature"));
  await screen.findByLabelText("Quick fix");
  (globalThis as unknown as { history: { back(): void } }).history.back();
  await waitFor(() => assert.ok(!screen.queryByLabelText("Quick fix")));
  // react-native-web gives the sheet back its dialog role in a state update after the menu's Modal goes.
  await waitFor(() => assert.ok(screen.queryByRole("dialog", { name: task.title })));
  assert.equal(closed(), 0);
});

test("the sheet sits in the frame it's given, the board's, not the whole window", async () => {
  const task = taskView({ stepId: "build" });
  renderWithClient(<MoveSheet taskId={task.id} theme={THEME} frame={{ x: 240, y: 40, width: 800, height: 600 }} onClose={() => {}} />, { rpc: [detail(task)] });
  const frame = (await screen.findByTestId("move-sheet-frame")) as unknown as { style: Record<string, string> };
  assert.deepEqual([frame.style.left, frame.style.top, frame.style.width, frame.style.height], ["240px", "40px", "800px", "600px"]);
});

// The project's TypeScript has no DOM lib.
const dom = globalThis as unknown as { document: EventTarget & { activeElement: unknown }; KeyboardEvent: new (type: string, init: object) => Event };

test("picking a merge step offers no Start the step's work: a move by hand never merges", async () => {
  const deps: Track = { id: "deps", name: "Deps", description: "", workspace: "worktree", merges: true, steps: [BACKLOG, { id: "merge", name: "Merge", agent: false, merge: true, routes: { issues: "review" } }, { id: "review", name: "Review", agent: false, exit: "human" }, DONE] };
  const task = taskView({ stepId: "review", trackId: "deps" });
  sheet(task, { rpc: [detail(task), on(tracksListRpc, () => ({ tracks: [...BUILTIN_TRACKS, deps], errors: [], templates: TEMPLATES }))] });
  fireEvent.click(await screen.findByLabelText("Merge"));
  await screen.findByLabelText("Move to Merge");
  assert.ok(!screen.queryByText(/Start the step's work when moving/));
  fireEvent.click(screen.getByLabelText("Backlog"));
  assert.ok(await screen.findByText(/Start the step's work when moving/), "other steps still offer it");
});

test("the track picker leaves out a track that merges PRs on its own, except the task's own", async () => {
  const deps: Track = { id: "deps", name: "Deps", description: "", workspace: "worktree", merges: true, steps: [BACKLOG, { id: "merge", name: "Merge", agent: false, merge: true, routes: { issues: "review" } }, { id: "review", name: "Review", agent: false, exit: "human" }, DONE] };
  const task = taskView({ stepId: "backlog" });
  sheet(task, { rpc: [detail(task), on(tracksListRpc, () => ({ tracks: [...BUILTIN_TRACKS, deps], errors: [], templates: TEMPLATES }))] });
  fireEvent.click(await screen.findByLabelText("Define"));
  fireEvent.click(screen.getByLabelText("Track: Feature"));
  await screen.findByLabelText("Quick fix");
  assert.ok(!screen.queryByLabelText("Deps"));
});
