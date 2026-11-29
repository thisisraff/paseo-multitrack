import { test } from "node:test";
import assert from "node:assert/strict";
import { TaskMenu } from "../../client/TaskMenu.tsx";
import { menuPlacement } from "../../client/popover.tsx";
import { taskArchiveRpc, taskMoveRpc, taskStartSessionRpc, tracksListRpc, type CardView } from "../../shared/rpc.ts";
import { BACKLOG, DONE } from "../../shared/tracks.ts";
import { THEME, card, taskView } from "./fixtures.ts";
import { resetToasts, toasts } from "./fake-plugin/react-native.tsx";
import { act, fireEvent, on, renderWithClient, screen, waitFor, type RpcFake } from "./render.tsx";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";

function menu(task: CardView, anchor = { x: 1100, y: 100, width: 36, height: 36 }, moveRpc = on(taskMoveRpc, ({ stepId }) => ({ task: taskView({ ...task, stepId }) })), rpc: RpcFake[] = []) {
  const log: string[] = [];
  const result = renderWithClient(
    <TaskMenu
      task={task}
      theme={THEME}
      anchor={anchor}
     
      onOpen={(id) => log.push(`open ${id}`)}
      onOpenSession={task.currentAgentId ? () => log.push("session") : undefined}
      onMoreOptions={(id) => log.push(`more ${id}`)}
      onClose={() => log.push("close")}
    />,
    {
      rpc: [
        moveRpc,
        on(taskArchiveRpc, () => ({ task: taskView({ ...task, archivedAt: "2026-10-30T10:00:00.000Z" }) })),
        ...rpc,
      ],
    },
  );
  return { ...result, log };
}

test("the menu offers Open, Move to, More move options and Archive, and Open session only with a session", () => {
  menu(card({ stepId: "build" }));
  for (const item of ["Open", "Move to", "More move options…", "Archive"]) assert.ok(screen.queryByRole("menuitem", { name: item }), item);
  assert.ok(!screen.queryByRole("menuitem", { name: "Open session" }));
});

test("Open and Open session do what they say and close the menu", () => {
  const { log } = menu(card({ id: "tsk_7", stepId: "build", currentAgentId: "agt_1", workspaceId: "wks_1" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Open session" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Open" }));
  assert.deepEqual(log, ["session", "close", "open tsk_7", "close"]);
});

test("Move to lists the track's steps, the current one checked, and one click moves the task with the default options", async () => {
  const { calls, log } = menu(card({ stepId: "build" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Move to" }));
  const current = screen.getByRole("menuitem", { name: "Build" });
  assert.ok((current as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true");
  fireEvent.click(screen.getByRole("menuitem", { name: "Review" }));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.move")));
  assert.deepEqual(calls.find((c) => c.method === "task.move")!.input, { id: "tsk_1", stepId: "review", stopRunning: true, runAutomation: true, doneActions: true });
  assert.ok(log.includes("close"));
});

test("Move to can leave the step's agent unstarted: unchecked, the move doesn't start a session", async () => {
  const { calls } = menu(card({ stepId: "build" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Move to" }));
  const start = screen.getByRole("menuitemcheckbox", { name: "Start the step's work" }) as unknown as { getAttribute(n: string): string | null };
  assert.ok(start.getAttribute("aria-checked") === "true", "on by default, as in the Move sheet");
  fireEvent.click(start as unknown as Parameters<typeof fireEvent.click>[0]);
  assert.ok(start.getAttribute("aria-checked") === "false");
  fireEvent.click(screen.getByRole("menuitem", { name: "Review" }));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.move")));
  assert.deepEqual(calls.find((c) => c.method === "task.move")!.input, { id: "tsk_1", stepId: "review", stopRunning: true, runAutomation: false, doneActions: true });
});

test("a move that fails keeps the menu open and says why", async () => {
  const task = card({ stepId: "build" });
  const { log } = menu(task, undefined, on(taskMoveRpc, () => Promise.reject(new Error("worktree is busy"))));
  fireEvent.click(screen.getByRole("menuitem", { name: "Move to" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Review" }));
  await waitFor(() => assert.ok(screen.queryByText("worktree is busy")));
  assert.ok(!log.includes("close"));
});

test("a running deploy holds the task, so Move to is disabled", () => {
  menu(card({ stepId: "deploy", deploy: { id: "dep_1", kind: "deploy", state: "running", command: "ship", startedAt: "2026-10-30T10:00:00.000Z", finishedAt: null, exitCode: null, reason: null, outputTail: null } }));
  const move = screen.getByRole("menuitem", { name: "Move to" }) as unknown as { getAttribute(n: string): string | null };
  assert.ok(move.getAttribute("aria-disabled") === "true");
});

test("a running in: project script holds the task, so Move to and More move options are disabled", () => {
  menu(card({ stepId: "deploy", wrapup: { position: 2, total: 2, name: "Deploy", kind: "command", state: "running", detail: null, agentId: null, inProject: true, run: { id: "dpl_1", kind: "project", state: "running", command: "./ship.sh", startedAt: "2026-10-30T10:00:00.000Z", finishedAt: null, exitCode: null, reason: null, outputTail: null } } }));
  for (const name of ["Move to", "More move options…"]) {
    const item = screen.getByRole("menuitem", { name }) as unknown as { getAttribute(n: string): string | null };
    assert.ok(item.getAttribute("aria-disabled") === "true", name);
  }
});

test("Archive archives the task and closes; More move options hands over to the Move sheet", async () => {
  const { calls, log } = menu(card({ id: "tsk_1", stepId: "build" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "More move options…" }));
  assert.deepEqual(log, ["more tsk_1"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }));
  await waitFor(() => assert.ok(log.includes("close")));
  assert.deepEqual(calls.filter((c) => c.method === "task.archive"), [{ method: "task.archive", input: { id: "tsk_1" } }]);
});

const dom = globalThis as unknown as { document: { activeElement: unknown; dispatchEvent(e: unknown): void }; KeyboardEvent: new (type: string, init: object) => unknown };
const focused = () => dom.document.activeElement;

test("the menu opens with focus on Open; Move to moves focus to its page's first item, and back returns to Open", async () => {
  menu(card({ stepId: "build" }));
  await waitFor(() => assert.ok(focused() === screen.getByRole("menuitem", { name: "Open" })));
  fireEvent.click(screen.getByRole("menuitem", { name: "Move to" }));
  const back = screen.getAllByRole("menuitem", { name: "Move to" })[0];
  await waitFor(() => assert.ok(focused() === back));
  fireEvent.click(back!);
  await waitFor(() => assert.ok(focused() === screen.getByRole("menuitem", { name: "Open" })));
});

test("on the Move to page ↓ skips the task's own step, which can't be picked", async () => {
  menu(card({ stepId: "build" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Move to" }));
  const names = screen.getAllByRole("menuitem").map((el) => (el as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-label"));
  const at = names.indexOf("Build");
  const before = screen.getAllByRole("menuitem")[at - 1] as unknown as { focus(): void };
  before.focus();
  fireEvent.keyDown(focused() as HTMLElement, { key: "ArrowDown" });
  assert.ok(focused() === screen.getAllByRole("menuitem")[at + 1]);
});

test("Escape closes the menu", async () => {
  const { log } = menu(card({ stepId: "build" }));
  await waitFor(() => assert.ok(focused() === screen.getByRole("menuitem", { name: "Open" })));
  dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.deepEqual(log, ["close"]);
});

test("a press outside the menu closes it", () => {
  const { log } = menu(card({ stepId: "build" }));
  fireEvent.click(screen.getByLabelText("Close menu"));
  assert.deepEqual(log, ["close"]);
});

test("resizing the window closes the menu, since its rect can't follow the ⋯", () => {
  const { log } = menu(card({ stepId: "build" }));
  // react-native-web reads the window's size from the root element, which happy-dom always lays out at 0.
  const dom = globalThis as unknown as { document: { documentElement: object }; dispatchEvent(e: Event): void };
  const root = dom.document.documentElement;
  try {
    Object.defineProperty(root, "clientWidth", { value: 800, configurable: true });
    act(() => dom.dispatchEvent(new Event("resize")));
    assert.deepEqual(log, ["close"]);
  } finally {
    delete (root as { clientWidth?: number }).clientWidth;
    act(() => dom.dispatchEvent(new Event("resize")));
  }
});

test("an Archive that lands after its menu is gone doesn't close the menu open by then", async () => {
  let land!: () => void;
  const log: string[] = [];
  const task = card({ stepId: "build" });
  const { unmount, calls } = renderWithClient(
    <TaskMenu task={task} theme={THEME} anchor={{ x: 1100, y: 100, width: 36, height: 36 }} onOpen={() => {}} onMoreOptions={() => {}} onClose={() => log.push("close")} />,
    { rpc: [on(taskArchiveRpc, () => new Promise((resolve) => (land = () => resolve({ task: taskView({ ...task, archivedAt: "2026-10-30T10:00:00.000Z" }) }))))] },
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.archive")));
  // Dismissed while archiving; the board would show another task's menu next.
  unmount();
  land();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(log, []);
});

test("the menu opens below its ⋯ when it fits, above when only that fits, else on the roomier side", () => {
  const bounds = { width: 1200, height: 800 };
  const at = (y: number) => ({ x: 1100, y, width: 36, height: 36 });
  assert.deepEqual(menuPlacement(at(100), bounds, 300), { top: 140 });
  assert.deepEqual(menuPlacement(at(600), bounds, 300), { bottom: 204 });
  // 500 px tall: fits neither way from the middle; below has 400 px, above 300.
  assert.deepEqual(menuPlacement(at(300), bounds, 500), { top: 340 });
  assert.deepEqual(menuPlacement(at(500), bounds, 600), { bottom: 304 });
});

const backlogTask = (over: Partial<CardView> = {}) => card({ id: "tsk_7", trackId: "feature", stepId: "backlog", ...over });
const decideFirst = on(tracksListRpc, () => ({ tracks: [...BUILTIN_TRACKS, { id: "custom", name: "Custom", description: "", workspace: "main" as const, steps: [BACKLOG, { id: "decide", name: "Decide", agent: false }, DONE], template: "custom" }], errors: [], templates: [] }));
const itemNames = () => screen.getAllByRole("menuitem").map((el) => (el as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-label"));
const moveOk = (task: CardView) => on(taskMoveRpc, ({ stepId }) => ({ task: taskView({ ...task, stepId }) }));

test("a Backlog task's menu has Start <first step> right after Open and Open session, above Move to", async () => {
  menu(backlogTask({ currentAgentId: "agt_1", workspaceId: "wks_1" }));
  await waitFor(() => assert.deepEqual(itemNames(), ["Open", "Open session", "Start Define", "Move to", "More move options…", "Archive"]));
});

test("a track that opens with a human step gets Advance to <step> instead", async () => {
  const task = backlogTask({ trackId: "custom" });
  menu(task, undefined, moveOk(task), [decideFirst]);
  assert.ok(await screen.findByRole("menuitem", { name: "Advance to Decide" }));
});

test("the menu offers neither outside Backlog, nor on an archived task", async () => {
  const { unmount } = menu(card({ stepId: "build" }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(itemNames(), ["Open", "Move to", "More move options…", "Archive"]);
  unmount();
  menu(backlogTask({ archivedAt: "2026-10-30T10:00:00.000Z" }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(itemNames(), ["Open", "Move to", "More move options…", "Archive"]);
});

test("Start into a step whose hooks run first says its agent starts after them", async () => {
  resetToasts();
  const task = backlogTask();
  const { log } = menu(task, undefined, moveOk(task), [on(taskStartSessionRpc, () => ({ task: taskView({ stepId: "define", wrapup: { position: 1, total: 1, name: "Lint", kind: "command", state: "running", detail: null, agentId: null, run: null } }), agentId: null, workspaceId: null }))]);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Start Define" }));
  await waitFor(() => assert.ok(log.includes("close")));
  assert.deepEqual(toasts, ["Define's hooks are running; its agent starts after them"]);
});

test("Start starts the session and closes the menu only once it lands, holding the other moves meanwhile", async () => {
  resetToasts();
  let answer!: (value: { task: ReturnType<typeof taskView>; agentId: string; workspaceId: string }) => void;
  const task = backlogTask();
  const { calls, log } = menu(task, undefined, moveOk(task), [on(taskStartSessionRpc, () => new Promise((resolve) => (answer = resolve)))]);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Start Define" }));
  const pending = await screen.findByRole("menuitem", { name: "Starting…" });
  assert.ok((pending as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true");
  assert.ok((screen.getByRole("menuitem", { name: "Move to" }) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true");
  assert.ok((screen.getByRole("menuitem", { name: "More move options…" }) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true");
  assert.ok(!log.includes("close"));
  answer({ task: taskView(), agentId: "agt_1", workspaceId: "wks_1" });
  await waitFor(() => assert.ok(log.includes("close")));
  assert.deepEqual(calls.find((c) => c.method === "task.start-session")?.input, { id: "tsk_7" });
  assert.deepEqual(toasts, ["Started Define"]);
  assert.ok(!log.includes("session"), "no session opens");
});

test("Advance moves the task with a drag's options and closes the menu", async () => {
  resetToasts();
  const task = backlogTask({ trackId: "custom" });
  const { calls, log } = menu(task, undefined, moveOk(task), [decideFirst]);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Advance to Decide" }));
  await waitFor(() => assert.ok(log.includes("close")));
  assert.deepEqual(calls.find((c) => c.method === "task.move")?.input, { id: "tsk_7", stepId: "decide", stopRunning: true, runAutomation: true, doneActions: true });
  assert.deepEqual(toasts, ["Moved to Decide"]);
});

test("an action that fails says why inside the menu, which stays open", async () => {
  const task = backlogTask();
  const { log } = menu(task, undefined, moveOk(task), [on(taskStartSessionRpc, () => Promise.reject(new Error("provider offline")))]);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Start Define" }));
  assert.ok(await screen.findByText("provider offline"));
  assert.ok(!log.includes("close"));
});

const element = (task: CardView, log: string[] = []) => <TaskMenu task={task} theme={THEME} anchor={{ x: 1100, y: 100, width: 36, height: 36 }} onOpen={() => {}} onMoreOptions={() => {}} onClose={() => log.push("close")} />;

test("a Start that fails takes the item away, since the task has left Backlog, and keeps the error", async () => {
  const task = backlogTask();
  const { rerender } = renderWithClient(element(task), { rpc: [on(taskStartSessionRpc, () => Promise.reject(new Error("provider offline")))] });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Start Define" }));
  await screen.findByText("provider offline");
  rerender(element({ ...task, stepId: "define" }));
  assert.ok(!screen.queryByRole("menuitem", { name: "Start Define" }));
  assert.ok(screen.getByText("provider offline"));
});

test("the item stays while an Advance runs, though the board already shows the task in its new step", async () => {
  const task = backlogTask({ trackId: "custom" });
  let answer!: (value: { task: ReturnType<typeof taskView> }) => void;
  const log: string[] = [];
  const { rerender } = renderWithClient(element(task, log), { rpc: [decideFirst, on(taskMoveRpc, () => new Promise((resolve) => (answer = resolve)))] });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Advance to Decide" }));
  await screen.findByRole("menuitem", { name: "Moving…" });
  rerender(element({ ...task, stepId: "decide" }));
  assert.ok(screen.getByRole("menuitem", { name: "Moving…" }));
  await waitFor(() => assert.ok(answer));
  answer({ task: taskView({ ...task, stepId: "decide" }) });
  await waitFor(() => assert.ok(log.includes("close")));
});
