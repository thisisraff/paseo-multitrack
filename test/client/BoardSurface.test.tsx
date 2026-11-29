import { mock, test } from "node:test";
import type { z } from "zod";
import assert from "node:assert/strict";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { environmentManager, focusManager } from "@tanstack/react-query";
import { BoardSurface } from "../../client/BoardSurface.tsx";
import { shellArg } from "../../client/TrackerUnavailable.tsx";
import { useTaskDetail, useTaskSearch } from "../../client/hooks.ts";
import { useDropMove } from "../../client/TrackBoard.tsx";
import { boardView } from "../../client/board-state.ts";
import { openTracksEditor, setHost } from "../../client/host.ts";
import { newTaskDraft } from "../../client/new-task-draft.ts";
import { searchQuery } from "../../client/search-query.ts";
import { DEFAULT_PANE_SHARE, paneShare } from "../../client/pane-width.ts";
import { attachmentListRpc, boardGetRpc, cardSchema, draftDiscardRpc, projectsListRpc, taskCreateRpc, taskGetRpc, taskParkRpc, taskMoveRpc, taskSearchRpc, taskUnparkRpc, trackerStatusRpc, tracksListRpc, type TaskAgentView, type TaskView } from "../../shared/rpc.ts";
import type { Track } from "../../shared/tracks.ts";
import { taskMatcher } from "../../shared/task-search.ts";
import { THEME, board, doneTask, isLive, taskView } from "./fixtures.ts";
import { fakeClientContext } from "./fake-plugin/context.ts";
import { act, daemonBoard, fireEvent, on, renderHookWithClient, renderWithClient, screen, TEMPLATES, waitFor, within } from "./render.tsx";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";

const PROPS = { theme: THEME, host: { id: "local", label: "Local" }, layout: { compact: false, platform: "web" } } as PluginSurfaceProps;

function renderBoard() {
  const task = taskView({ id: "tsk_1", title: "Flag stale tasks", stepId: "build" });
  return renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [...daemonBoard([task]), on(projectsListRpc, () => ({ projects: [] }))],
  });
}

// The project's TypeScript has no DOM lib, so the few DOM shapes used here are declared.
const dom = globalThis as unknown as { document: EventTarget; MouseEvent: new (type: string, init: object) => Event };
const handle = () => screen.getByRole("separator", { name: "Resize pane" }) as unknown as EventTarget & { parentElement: { style: { width: string } } };

/** The side pane is the element the resize handle sits in. */
function paneWidth(): string {
  return handle().parentElement.style.width;
}

/**
 * A mouse event at `x`. react-native-web's responder measures drags with `pageX`, which happy-dom
 * leaves at 0 whatever the init says, so it's set on the event itself.
 */
function mouse(type: string, x: number): Event {
  const event = new dom.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 400, button: 0, buttons: 1 });
  Object.defineProperties(event, { pageX: { value: x }, pageY: { value: 400 } });
  return event;
}

/** Drag the handle by `dx` px the way a mouse does: down on it, then moves and up on the document. */
function drag(dx: number) {
  act(() => {
    handle().dispatchEvent(mouse("mousedown", 1000));
  });
  for (let i = 1; i <= 5; i++) {
    act(() => {
      dom.document.dispatchEvent(mouse("mousemove", 1000 + (dx * i) / 5));
    });
  }
  act(() => {
    dom.document.dispatchEvent(mouse("mouseup", 1000 + dx));
  });
}

/** A fresh board. On lanes, which most tests here are about; the grid's own tests pick it. */
function reset() {
  paneShare.set(DEFAULT_PANE_SHARE);
  searchQuery.set("");
  boardView.reset();
  boardView.set({ layout: "lanes" });
  const draft = newTaskDraft.current();
  if (draft) newTaskDraft.end(draft.id);
}

test("dragging the task pane's left border 100 px leftwards widens it from 420 to 520 px", async () => {
  reset();
  renderBoard();
  fireEvent.click(await screen.findByText("Flag stale tasks"));
  assert.equal(paneWidth(), "420px");
  drag(-100);
  assert.equal(paneWidth(), "520px");
});

test("the New Task pane opens at the width the task pane was dragged to", async () => {
  reset();
  renderBoard();
  fireEvent.click(await screen.findByText("Flag stale tasks"));
  drag(-100);
  fireEvent.click(screen.getAllByText("New task").at(-1)!);
  assert.equal(paneWidth(), "520px");
});

const asked = taskView({
  id: "tsk_q",
  key: "FEAT-2",
  title: "Pick a database",
  stepId: "define",
  ball: {
    state: "needs_me",
    reason: "Agent asked a question",
    since: "2026-10-01T09:00:00.000Z",
    message: null,
    questions: [{ text: "Which DB?", recommended: null, options: [{ label: "SQLite", description: null }, { label: "Postgres", description: null }] }],
    replyTo: "message",
  },
});
const finished = taskView({
  id: "tsk_f",
  key: "FEAT-3",
  title: "Retry the import",
  stepId: "build",
  ball: { state: "needs_me", reason: "Agent finished, your turn", since: "2026-10-01T08:00:00.000Z", message: null, questions: [], replyTo: null },
});

function renderNeedsYou(compact = false) {
  reset();
  const tasks = [asked, finished];
  return renderWithClient(<BoardSurface {...PROPS} layout={{ ...PROPS.layout, compact }} />, {
    rpc: [
      ...daemonBoard(tasks),
      on(projectsListRpc, () => ({ projects: [] })),
      on(taskGetRpc, ({ id }) => ({ task: tasks.find((t) => t.id === id)!, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
    ],
  });
}

type Filled = { style: { backgroundColor: string } };

test("Needs you lists one row per task, newest first", async () => {
  renderNeedsYou();
  await screen.findByTestId("inbox-row-tsk_q");
  const rows = screen.getAllByTestId(/^inbox-row-/).map((r) => (r as unknown as { getAttribute(n: string): string }).getAttribute("data-testid"));
  assert.deepEqual(rows, ["inbox-row-tsk_q", "inbox-row-tsk_f"]);
});

test("Answer opens the task beside the board at its reply form, the first option focused", async () => {
  renderNeedsYou();
  fireEvent.click(await screen.findByLabelText("Answer"));
  const option = await screen.findByLabelText("SQLite");
  assert.ok((globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === option);
  assert.ok(screen.getByLabelText("Send reply"));
});

test("the task open beside the board is highlighted in Needs you", async () => {
  renderNeedsYou();
  const fill = (id: string) => (screen.getByTestId(`inbox-row-${id}`) as unknown as Filled).style.backgroundColor;
  await screen.findByTestId("inbox-row-tsk_q");
  const before = fill("tsk_q");
  fireEvent.click(screen.getAllByLabelText("Pick a database, Agent asked a question")[0]!);
  await screen.findByLabelText("Send reply");
  assert.ok(fill("tsk_q") !== before);
  assert.ok(fill("tsk_f") === before);
});

// --- parked items ---

function renderParking(tasks: TaskView[]) {
  reset();
  return renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      ...daemonBoard(tasks),
      on(projectsListRpc, () => ({ projects: [] })),
      on(taskParkRpc, ({ id }) => ({ task: { ...tasks.find((t) => t.id === id)!, parked: true } })),
      on(taskUnparkRpc, ({ id }) => ({ task: { ...tasks.find((t) => t.id === id)!, parked: false } })),
    ],
  });
}

test("Park on a Needs you row parks the task for the ball the row shows", async () => {
  const { calls } = renderParking([asked, finished]);
  await screen.findByTestId("inbox-row-tsk_f");
  fireEvent.click(within(screen.getByTestId("inbox-row-tsk_f")).getByLabelText("Park"));
  await waitFor(() =>
    assert.deepEqual(calls.filter((c) => c.method === "task.park").map((c) => c.input), [
      { id: "tsk_f", ball: { state: "needs_me", reason: "Agent finished, your turn", since: "2026-10-01T08:00:00.000Z" } },
    ]),
  );
});

test("Unpark on a parked row unparks it", async () => {
  const { calls } = renderParking([asked, { ...finished, parked: true }]);
  fireEvent.click(await screen.findByText("+ 1 parked"));
  fireEvent.click(await screen.findByLabelText("Unpark"));
  await waitFor(() => assert.deepEqual(calls.filter((c) => c.method === "task.unpark").map((c) => c.input), [{ id: "tsk_f" }]));
});

const rowIds = () => screen.getAllByTestId(/^inbox-row-/).map((r) => (r as unknown as { getAttribute(n: string): string }).getAttribute("data-testid"));

test("the Needs you header counts what isn't parked, and parked items wait behind + N parked, collapsed", async () => {
  renderParking([asked, { ...finished, parked: true }]);
  await screen.findByTestId("inbox-row-tsk_q");
  assert.ok(screen.getByText("+ 1 parked"));
  assert.deepEqual(rowIds(), ["inbox-row-tsk_q"]);
  assert.ok(screen.getAllByText("1").length > 0, "the header counts 1");

  fireEvent.click(screen.getByText("+ 1 parked"));
  assert.ok(await screen.findByText("Hide parked"));
  assert.deepEqual(rowIds(), ["inbox-row-tsk_q", "inbox-row-tsk_f"], "parked rows come below the others");
  fireEvent.click(screen.getByText("Hide parked"));
  assert.deepEqual(rowIds(), ["inbox-row-tsk_q"]);
});

test("the + N parked toggle stays open through a board remount, and a reset collapses it", async () => {
  const { unmount } = renderParking([asked, { ...finished, parked: true }]);
  fireEvent.click(await screen.findByText("+ 1 parked"));
  await screen.findByText("Hide parked");
  unmount();
  renderWithClient(<BoardSurface {...PROPS} />, { rpc: [...daemonBoard([asked, { ...finished, parked: true }]), on(projectsListRpc, () => ({ projects: [] }))] });
  assert.ok(await screen.findByText("Hide parked"));
  assert.ok(screen.getByTestId("inbox-row-tsk_f"));
  boardView.reset();
  assert.ok(await screen.findByText("+ 1 parked"));
});

test("with everything parked, Needs you is all caught up, with + N parked under it", async () => {
  renderParking([{ ...asked, parked: true }, { ...finished, parked: true }]);
  assert.ok(await screen.findByText("You're all caught up."));
  assert.ok(screen.getByText("+ 2 parked"));
  assert.ok(!screen.queryByTestId("inbox-row-tsk_q"));
});

test("the summary line leaves parked items out of need you, like the sidebar", async () => {
  renderParking([asked, { ...finished, parked: true }]);
  await screen.findByTestId("inbox-row-tsk_q");
  const summary = (_: string, el: unknown) => (el as { textContent?: string } | null)?.textContent === "1 needs you";
  assert.ok(screen.getAllByText(summary).length > 0);
});

test("the board's heading is its counts, with no Tasks title", async () => {
  renderParking([asked, { ...finished, parked: true }]);
  await screen.findByTestId("inbox-row-tsk_q");
  assert.equal((screen.getByRole("heading") as { textContent?: string }).textContent, "1 needs you");
  assert.ok(!screen.queryByText("Tasks"));
});

test("with nothing parked there is no + N parked", async () => {
  renderParking([asked, finished]);
  await screen.findByTestId("inbox-row-tsk_q");
  assert.ok(!screen.queryByText(/parked/));
});

test("the header has no Tracks button", async () => {
  reset();
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [...daemonBoard([taskView({ id: "tsk_1", title: "Flag stale tasks" })]), on(projectsListRpc, () => ({ projects: [] }))],
  });
  await screen.findByLabelText("Edit Feature track");
  assert.ok(!screen.queryByLabelText("Tracks"));
});

test("compact layouts hide Edit track", async () => {
  reset();
  renderWithClient(<BoardSurface {...PROPS} layout={{ compact: true, platform: "web" } as PluginSurfaceProps["layout"]} />, {
    rpc: [...daemonBoard([taskView({ id: "tsk_1", title: "Flag stale tasks" })]), on(projectsListRpc, () => ({ projects: [] }))],
  });
  await screen.findByLabelText("Backlog, 1 task");
  assert.ok(!screen.queryByLabelText("Edit Feature track"));
});

test("the board opens on Grid, the switch's Lanes brings the steps back, and a new Tasks page keeps the choice", async () => {
  reset();
  boardView.reset();
  const first = renderBoard();
  await screen.findByLabelText("Build, step 4 of 10");
  assert.ok((screen.getByLabelText("Grid") as unknown as ElementNode).getAttribute("aria-checked") === "true");
  // The track's header and Edit track stay above its table.
  assert.ok(screen.queryByLabelText("Edit Feature track"));
  fireEvent.click(screen.getByLabelText("Lanes"));
  await waitFor(() => assert.ok(!screen.queryByLabelText("Build, step 4 of 10")));
  first.unmount();
  renderBoard();
  await screen.findByLabelText("Edit Feature track");
  assert.ok(!screen.queryByLabelText("Build, step 4 of 10"));
  fireEvent.click(screen.getByLabelText("Grid"));
  await screen.findByLabelText("Build, step 4 of 10");
});

test("on a desktop grid a row's ⋯ opens the task's menu beside it, and More move options opens the Move sheet", async () => {
  reset();
  boardView.set({ layout: "grid" });
  renderBoard();
  // It opens more than Move, so it says so to a screen reader.
  fireEvent.click(await screen.findByLabelText("Actions for Flag stale tasks"));
  await screen.findByRole("menu");
  // The menu, not the sheet, which has a Close button.
  assert.ok(!screen.queryByLabelText("Close"));
  fireEvent.click(screen.getByRole("menuitem", { name: "More move options…" }));
  await waitFor(() => assert.ok(!screen.queryByRole("menu")));
  assert.ok((await screen.findAllByLabelText("Close")).length > 0);
});

test("Escape closes a row's task menu and gives focus back to the row's ⋯", async () => {
  reset();
  boardView.set({ layout: "grid" });
  renderBoard();
  const more = await screen.findByLabelText("Actions for Flag stale tasks");
  const attr = (n: string) => (screen.getByLabelText("Actions for Flag stale tasks") as unknown as { getAttribute(n: string): string | null }).getAttribute(n);
  // It says it opens a menu, and whether the menu is open.
  assert.ok(attr("aria-haspopup") === "menu");
  assert.ok(attr("aria-expanded") === "false");
  (more as unknown as { focus(): void }).focus();
  fireEvent.click(more);
  await waitFor(() => assert.ok(attr("aria-expanded") === "true"));
  const doc = globalThis as unknown as { document: { activeElement: unknown; dispatchEvent(e: unknown): void }; KeyboardEvent: new (type: string, init: object) => unknown };
  await waitFor(() => assert.ok(doc.document.activeElement === screen.getByRole("menuitem", { name: "Open" })));
  act(() => doc.document.dispatchEvent(new doc.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await waitFor(() => assert.ok(!screen.queryByRole("menu")));
  assert.ok(doc.document.activeElement === screen.getByLabelText("Actions for Flag stale tasks"));
});

test("compact layouts offer the grid too, in place of the list", async () => {
  reset();
  boardView.set({ layout: "grid" });
  renderWithClient(<BoardSurface {...PROPS} layout={{ compact: true, platform: "web" } as PluginSurfaceProps["layout"]} />, {
    rpc: [...daemonBoard([taskView({ id: "tsk_1", title: "Flag stale tasks", stepId: "build" })]), on(projectsListRpc, () => ({ projects: [] }))],
  });
  await screen.findByLabelText("Build, step 4 of 10");
  assert.ok(!screen.queryByLabelText("Edit Feature track"));
});

test("Edit track on a lane opens the editor on that track", async () => {
  reset();
  const { calls } = renderBoard();
  fireEvent.click(await screen.findByLabelText("Edit Feature track"));
  await screen.findByLabelText("← Tasks");
  assert.deepEqual(calls.find((c) => c.method === "tracks.get")!.input, { trackId: "feature" });
});

test("an empty desktop board offers Edit tracks, which opens the editor", async () => {
  reset();
  renderWithClient(<BoardSurface {...PROPS} />, { rpc: [...daemonBoard([]), on(projectsListRpc, () => ({ projects: [] }))] });
  fireEvent.click(await screen.findByLabelText("Edit tracks"));
  await screen.findByLabelText("← Tasks");
});

test("an empty compact board has no Edit tracks", async () => {
  reset();
  renderWithClient(<BoardSurface {...PROPS} layout={{ compact: true, platform: "web" } as PluginSurfaceProps["layout"]} />, {
    rpc: [...daemonBoard([]), on(projectsListRpc, () => ({ projects: [] }))],
  });
  await screen.findByText("No tasks yet. Create one to get started.");
  assert.ok(!screen.queryByLabelText("Edit tracks"));
});

test("an open track editor stays open when the window narrows to a compact layout", async () => {
  reset();
  const rpc = [...daemonBoard([taskView({ id: "tsk_1", title: "Flag stale tasks" })]), on(projectsListRpc, () => ({ projects: [] }))];
  const { rerender } = renderWithClient(<BoardSurface {...PROPS} />, { rpc });
  fireEvent.click(await screen.findByLabelText("Edit Feature track"));
  await screen.findByLabelText("← Tasks");
  rerender(<BoardSurface {...PROPS} layout={{ compact: true, platform: "web" } as PluginSurfaceProps["layout"]} />);
  assert.ok(screen.queryByLabelText("← Tasks"));
});

test("Edit tracks from the command center opens the editor on the board it opens, not on one already open", async () => {
  reset();
  // Paseo's router pushes a new Tasks page each time; the one already open stays mounted below it.
  renderBoard();
  await screen.findByText("Flag stale tasks");
  act(() => openTracksEditor("quick"));
  assert.ok(!screen.queryByLabelText("← Tasks"));
  const { calls } = renderBoard();
  await screen.findByLabelText("← Tasks");
  assert.equal(screen.queryAllByLabelText("← Tasks").length, 1);
  assert.deepEqual(calls.find((c) => c.method === "tracks.get")!.input, { trackId: "quick" });
});

test("a compact board ignores an Edit tracks request made before it mounted", async () => {
  reset();
  openTracksEditor("quick");
  renderWithClient(<BoardSurface {...PROPS} layout={{ compact: true, platform: "web" } as PluginSurfaceProps["layout"]} />, {
    rpc: [...daemonBoard([taskView({ id: "tsk_1", title: "Flag stale tasks" })]), on(projectsListRpc, () => ({ projects: [] }))],
  });
  await screen.findByLabelText("Backlog, 1 task");
  assert.ok(!screen.queryByLabelText("← Tasks"));
});

const done = { state: "done" as const, reason: "Done", since: null, message: null, questions: [], replyTo: null };

/** Five tasks over three tracks; Quick fix has none. */
const SEARCH_TASKS: TaskView[] = [
  taskView({ id: "tsk_1", key: "FEAT-1", title: "Deploy step", trackId: "feature", stepId: "build" }),
  taskView({ id: "tsk_2", key: "BUG-2", title: "Fix the script", description: "It breaks every **deploy**.", trackId: "bugfix", stepId: "fix" }),
  taskView({ id: "tsk_3", key: "FEAT-3", title: "Write the docs", trackId: "feature", stepId: "backlog" }),
  taskView({ id: "tsk_4", key: "RES-4", title: "Compare queues", trackId: "research", stepId: "research" }),
  taskView({ id: "tsk_5", key: "FEAT-5", title: "Old cleanup", trackId: "feature", stepId: "done", ball: done }),
];

/** `task.search` as the daemon answers it: the same rules, over the whole tasks, definitions included; live matches as ids, settled ones as cards. */
const searchFake = (tasks: TaskView[]) =>
  on(taskSearchRpc, ({ query }) => {
    const matches = taskMatcher(query);
    const found = matches ? tasks.filter(matches) : [];
    return { ids: found.filter(isLive).map((t) => t.id), tasks: found.filter((t) => !isLive(t)).map((t) => cardSchema.parse(t)) };
  });

function renderSearchBoard(tasks: TaskView[] = SEARCH_TASKS, props: PluginSurfaceProps = PROPS) {
  return renderWithClient(<BoardSurface {...props} />, {
    rpc: [...daemonBoard(tasks), on(projectsListRpc, () => ({ projects: [] })), searchFake(tasks)],
  });
}

const search = (text: string) => fireEvent.change(screen.getByLabelText("Search tasks"), { target: { value: text } });

/** Search, then wait for the search to land: the board narrows once typing pauses and the daemon answers. */
async function searched(text: string) {
  search(text);
  await waitFor(() => assert.ok(!screen.queryByLabelText("Searching")));
}

test("typing a search narrows the board to the matching tasks, in any track, and hides tracks without a match", async () => {
  reset();
  renderSearchBoard();
  await screen.findByText("Compare queues");
  assert.ok(screen.queryByText("Other tracks"));
  search("deploy");
  // "Fix the script" says deploy only in its definition, which the daemon finds.
  await screen.findByText('Showing 2 of 5 tasks matching "deploy"');
  assert.ok(screen.queryByText("Fix the script"));
  assert.ok(!screen.queryByText("Write the docs"));
  assert.ok(!screen.queryByText("Compare queues"));
  assert.ok(!screen.queryByText("Old cleanup"));
  assert.ok(!screen.queryByText("Research"));
  assert.ok(!screen.queryByText("Other tracks"));
});

test("a search lands whole once typing pauses, with a spinner in the field while it's on its way", async () => {
  reset();
  renderSearchBoard();
  await screen.findByText("Compare queues");
  assert.ok(!screen.queryByLabelText("Searching"));
  search("deploy");
  // Nothing narrows mid-typing, so the board doesn't blink a title match in and a definition match after it.
  assert.ok(screen.queryByText("Compare queues"));
  assert.ok(screen.queryByLabelText("Searching"));
  await screen.findByText('Showing 2 of 5 tasks matching "deploy"');
  assert.ok(screen.queryByText("Deploy step"));
  assert.ok(screen.queryByText("Fix the script"));
  assert.ok(!screen.queryByText("Compare queues"));
  assert.ok(!screen.queryByLabelText("Searching"));
});

test("while searching, the summary says how many tasks match, and nothing matching says so", async () => {
  reset();
  renderSearchBoard();
  await screen.findByText("Compare queues");
  search("deploy");
  await screen.findByText('Showing 2 of 5 tasks matching "deploy"');
  search("zzz");
  await screen.findByText('No tasks match "zzz"');
  assert.ok(!screen.queryByText("Needs you"));
  assert.ok(!screen.queryByText("No tasks yet. Create one to get started."));
  search("");
  assert.ok(!screen.queryByText(/Showing/));
  // The counts line is back: four tasks wait in their steps.
  assert.ok(screen.queryAllByText("waiting", { exact: false }).length > 0);
});

test("while searching, Needs you speaks of the matches", async () => {
  reset();
  renderSearchBoard();
  await screen.findByText("You're all caught up.");
  await searched("deploy");
  assert.ok(screen.queryByText("None of the matches need you."));
  assert.ok(!screen.queryByText("You're all caught up."));
});

test("while searching, + N parked counts only the parked matches", async () => {
  reset();
  const finishedBall = { state: "needs_me" as const, reason: "Agent finished, your turn", since: "2026-10-01T08:00:00.000Z", message: null, questions: [], replyTo: null };
  renderSearchBoard([
    ...SEARCH_TASKS,
    taskView({ id: "tsk_6", key: "FEAT-6", title: "Deploy the parked one", stepId: "build", ball: finishedBall, parked: true }),
    taskView({ id: "tsk_7", key: "FEAT-7", title: "Another parked one", stepId: "build", ball: finishedBall, parked: true }),
  ]);
  assert.ok(await screen.findByText("+ 2 parked"));
  await searched("deploy");
  assert.ok(screen.getByText("+ 1 parked"));
});

test("a whitespace-only search hides nothing and leaves the summary alone", async () => {
  reset();
  renderSearchBoard();
  await screen.findByText("Compare queues");
  search("   ");
  assert.ok(screen.queryByText("Compare queues"));
  assert.ok(screen.queryByText("Other tracks"));
  assert.ok(!screen.queryByText(/Showing/));
});

test("a search and the project filter apply together", async () => {
  reset();
  renderSearchBoard([
    taskView({ id: "tsk_1", key: "FEAT-1", title: "Deploy the tracker", projectPath: "/a", projectName: "alpha", stepId: "build" }),
    taskView({ id: "tsk_2", key: "FEAT-2", title: "Deploy the site", projectPath: "/b", projectName: "beta", stepId: "build" }),
    taskView({ id: "tsk_3", key: "FEAT-3", title: "Tidy alpha", projectPath: "/a", projectName: "alpha", stepId: "build" }),
  ]);
  fireEvent.click(await screen.findByRole("radio", { name: "alpha" }));
  await searched("deploy");
  assert.ok(screen.queryByText("Deploy the tracker"));
  assert.ok(!screen.queryByText("Deploy the site"));
  assert.ok(!screen.queryByText("Tidy alpha"));
  assert.ok(screen.queryByText('Showing 1 of 2 tasks matching "deploy"'));
});

test("each project chip counts what needs you there, parked items aside, whichever project is picked", async () => {
  reset();
  const waiting: TaskView["ball"] = { state: "needs_me", reason: "Agent finished, your turn", since: null, message: null, questions: [], replyTo: null };
  renderSearchBoard([
    taskView({ id: "tsk_1", key: "FEAT-1", title: "One", projectPath: "/a", projectName: "alpha", stepId: "build", ball: waiting }),
    taskView({ id: "tsk_2", key: "FEAT-2", title: "Two", projectPath: "/a", projectName: "alpha", stepId: "build", ball: { ...waiting, state: "failed" } }),
    taskView({ id: "tsk_3", key: "FEAT-3", title: "Three", projectPath: "/a", projectName: "alpha", stepId: "build", ball: waiting, archivedAt: "2026-10-02T10:00:00.000Z" }),
    taskView({ id: "tsk_4", key: "FEAT-4", title: "Four", projectPath: "/b", projectName: "beta", stepId: "build" }),
    taskView({ id: "tsk_5", key: "FEAT-5", title: "Five", projectPath: "/a", projectName: "alpha", stepId: "build", ball: waiting, parked: true }),
  ]);
  await screen.findByRole("radio", { name: "alpha, 2 need you" });
  assert.ok(screen.queryByRole("radio", { name: "beta" }), "nothing waiting, no count");
  fireEvent.click(screen.getByRole("radio", { name: "beta" }));
  assert.ok(screen.queryByRole("radio", { name: "alpha, 2 need you" }));
});

const ARCHIVED_AT = "2026-10-02T10:00:00.000Z";
const LIVE_AND_ARCHIVED = [
  taskView({ id: "tsk_1", key: "FEAT-1", title: "Old", projectPath: "/b", projectName: "beta", stepId: "build", archivedAt: ARCHIVED_AT }),
  taskView({ id: "tsk_2", key: "FEAT-2", title: "Live", projectPath: "/a", projectName: "alpha", stepId: "build" }),
];

test("a project with only archived tasks has a chip only while Show archived is on", async () => {
  reset();
  renderSearchBoard(LIVE_AND_ARCHIVED);
  fireEvent.click(await screen.findByRole("button", { name: "Show archived" }));
  assert.ok(screen.queryByRole("radio", { name: "beta" }));
  assert.ok(screen.queryByRole("radio", { name: "All projects" }));
  fireEvent.click(screen.getByRole("button", { name: "Show archived" }));
  assert.ok(!screen.queryByRole("radio", { name: "beta" }));
  assert.ok(!screen.queryByRole("radio", { name: "All projects" }), "one project left: nothing to choose between");
  assert.ok(!screen.queryByRole("radio", { name: "alpha" }));
  assert.ok(!screen.queryByText("alpha"), "and cards don't name it");
});

test("a project with a live task keeps its chip with Show archived off", async () => {
  reset();
  renderSearchBoard([...LIVE_AND_ARCHIVED, taskView({ id: "tsk_3", key: "FEAT-3", title: "New", projectPath: "/b", projectName: "beta", stepId: "build" })]);
  assert.ok(await screen.findByRole("radio", { name: "beta" }));
});

test("a picked project that loses its chip falls back to All projects", async () => {
  reset();
  renderSearchBoard(LIVE_AND_ARCHIVED);
  fireEvent.click(await screen.findByRole("button", { name: "Show archived" }));
  fireEvent.click(screen.getByRole("radio", { name: "beta" }));
  assert.ok(!screen.queryByText("Live"));
  fireEvent.click(screen.getByRole("button", { name: "Show archived" }));
  assert.ok(screen.queryByText("Live"), "the board isn't left empty");
  fireEvent.click(screen.getAllByText("New task").at(-1)!);
  assert.equal(newTaskDraft.current()?.projectPath, "/a");
});

test("New task defaults to a project with a chip, not an archived-only one", async () => {
  reset();
  renderSearchBoard(LIVE_AND_ARCHIVED);
  await screen.findByRole("button", { name: "Show archived" });
  fireEvent.click(screen.getAllByText("New task").at(-1)!);
  assert.equal(newTaskDraft.current()?.projectPath, "/a");
});

test("✕ shows once there's text and clears the search", async () => {
  reset();
  renderSearchBoard();
  await screen.findByText("Compare queues");
  assert.ok(!screen.queryByLabelText("Clear search"));
  search("deploy");
  fireEvent.click(screen.getByLabelText("Clear search"));
  assert.ok(screen.queryByText("Compare queues"));
  assert.ok(!screen.queryByLabelText("Clear search"));
  assert.ok((screen.getByLabelText("Search tasks") as unknown as { value: string }).value === "");
});

test("Escape in the search field clears it", async () => {
  reset();
  renderSearchBoard();
  await screen.findByText("Compare queues");
  search("deploy");
  fireEvent.keyDown(screen.getByLabelText("Search tasks"), { key: "Escape" });
  assert.ok(screen.queryByText("Compare queues"));
  assert.ok(!screen.queryByText(/Showing/));
});

test("a task reference shows just that task, and one with no task says nothing matches", async () => {
  reset();
  renderSearchBoard();
  await screen.findByText("Compare queues");
  await searched("#4");
  assert.ok(screen.queryByText("Compare queues"));
  assert.ok(!screen.queryByText("Deploy step"));
  search("FEAT-99");
  await screen.findByText('No tasks match "FEAT-99"');
});

test("a match only in a definition shows once the daemon answers, and nothing-matches waits for it", async () => {
  reset();
  renderSearchBoard();
  await screen.findByText("Compare queues");
  search("breaks");
  // No title or key says "breaks", but the daemon hasn't answered yet, so the board doesn't say nothing matches.
  assert.ok(!screen.queryByText(/No tasks match/));
  await screen.findByText('Showing 1 of 5 tasks matching "breaks"');
  assert.ok(screen.queryByText("Fix the script"));
  assert.ok(!screen.queryByText("Deploy step"));
  // "fix" is in the title and "breaks" in the definition: only the daemon sees both.
  search("fix breaks");
  await screen.findByText('Showing 1 of 5 tasks matching "fix breaks"');
  assert.ok(screen.queryByText("Fix the script"));
});

const COMPACT_PROPS = { ...PROPS, layout: { compact: true, platform: "web" } } as PluginSurfaceProps;

/** Five finished releases, newest last, so Done would show only three of them. */
const releases = (): TaskView[] =>
  [1, 2, 3, 4, 5].map((i) =>
    taskView({ id: `tsk_r${i}`, key: `FEAT-${i}`, title: `Release ${i}`, stepId: "done", updatedAt: `2026-10-0${i}T10:00:00.000Z`, ball: done }),
  );

test("while searching, every matching Done task shows, not just the newest few", async () => {
  reset();
  renderSearchBoard([...releases(), taskView({ id: "tsk_x", key: "FEAT-9", title: "Other work", stepId: "build" })]);
  await screen.findByText("Other work");
  assert.ok(!screen.queryByText("Release 1"), "Done shows its newest three");
  await searched("release");
  for (const i of [1, 2, 3, 4, 5]) assert.ok(screen.queryByText(`Release ${i}`), `Release ${i}`);
  assert.ok(!screen.queryByText("+2 more"));
});

test("a settled card only a search found shows in its new step while the move is on its way", async () => {
  const shipped = taskView({ id: "tsk_d", key: "FEAT-2", title: "Deploy shipped", stepId: "done", ball: done });
  let release = () => {};
  const { result } = renderHookWithClient(() => ({ found: useTaskSearch("deploy"), move: useDropMove() }), {
    rpc: [
      ...daemonBoard([shipped]),
      searchFake([shipped]),
      on(taskMoveRpc, () => new Promise((resolve) => (release = () => resolve({ task: { ...shipped, stepId: "build" } })))),
    ],
  });
  await waitFor(() => assert.ok(!result.current.found.pending && result.current.found.cards.length === 1));
  act(() => result.current.move.mutate({ task: result.current.found.cards[0]!, trackId: "feature", stepId: "build" }));
  await waitFor(() => assert.equal(result.current.found.cards[0]?.stepId, "build"));
  assert.ok(result.current.move.isPending);
  release();
  await waitFor(() => assert.ok(!result.current.move.isPending));
});

// The compact board uses the built-in feature track, whose folds are module state shared with
// other tests: these only read the folds, never toggle them.
test("compact: a match in a folded Backlog or Done shows without unfolding, and folds again once the search is cleared", async () => {
  reset();
  renderSearchBoard(
    [
      taskView({ id: "tsk_b", key: "FEAT-1", title: "Deploy idea", stepId: "backlog" }),
      taskView({ id: "tsk_d", key: "FEAT-2", title: "Deploy shipped", stepId: "done", ball: done }),
      taskView({ id: "tsk_w", key: "FEAT-3", title: "Other work", stepId: "build" }),
    ],
    COMPACT_PROPS,
  );
  await screen.findByText("Other work");
  assert.ok(!screen.queryByText("Deploy idea"));
  await searched("deploy");
  assert.ok(screen.queryByText("Deploy idea"));
  assert.ok(screen.queryByText("Deploy shipped"));
  search("");
  assert.ok(!screen.queryByText("Deploy idea"));
  assert.ok(!screen.queryByText("Deploy shipped"));
});

test("compact: the search is still there after opening a match, whose screen goes on top of the board", async (t) => {
  reset();
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  const tasks = [
    taskView({ id: "tsk_1", key: "FEAT-1", title: "Deploy step", stepId: "build" }),
    taskView({ id: "tsk_2", key: "FEAT-2", title: "Other work", stepId: "build" }),
  ];
  renderWithClient(<BoardSurface {...COMPACT_PROPS} />, { rpc: [...daemonBoard(tasks), on(projectsListRpc, () => ({ projects: [] })), searchFake(tasks)] });
  await screen.findByText("Other work");
  await searched("deploy");
  const column = screen.getByTestId("board-column");
  fireEvent.click(screen.getByLabelText("Deploy step, In backlog"));
  assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_1", key: "FEAT-1" } }]);
  assert.ok(screen.getByTestId("board-column") === column);
  assert.ok(!isHidden(column), "the task isn't in the board's page");
  assert.ok((screen.getByLabelText("Search tasks") as unknown as { value: string }).value === "deploy");
  assert.ok(!screen.queryByText("Other work"));
});

test("the search outlives the board being unmounted", async () => {
  reset();
  const first = renderSearchBoard();
  await screen.findByText("Compare queues");
  search("deploy");
  first.unmount();
  renderSearchBoard();
  await screen.findByText("Deploy step");
  assert.ok(!screen.queryByText("Compare queues"));
  await screen.findByText('Showing 2 of 5 tasks matching "deploy"');
});

test("the board hides the close button Paseo draws above it, and gives it back when it closes", async () => {
  reset();
  // Stands in for Paseo's header: the surface's screen (body) holds it and the surface's body.
  // Another close button sits further up, before body in document order, as a screen below this
  // one would: the board must hide only the one nearest to it.
  type Button = { setAttribute(name: string, value: string): void; style: { display: string }; remove(): void };
  const doc = dom.document as unknown as {
    createElement(tag: string): Button;
    body: { appendChild(node: unknown): void };
    documentElement: { insertBefore(node: unknown, before: unknown): void };
  };
  const closeButton = () => {
    const button = doc.createElement("button");
    button.setAttribute("data-testid", "plugin-surface-close");
    return button;
  };
  const close = closeButton();
  doc.body.appendChild(close);
  const farther = closeButton();
  doc.documentElement.insertBefore(farther, doc.body);
  const display = () => close.style.display;
  try {
    const { unmount } = renderBoard();
    await screen.findByLabelText("Edit Feature track");
    assert.ok(display() === "none");
    assert.ok(farther.style.display === "");
    unmount();
    assert.ok(display() === "");
  } finally {
    close.remove();
    farther.remove();
  }
});

test("the board shows Loading until the first tracks.list reply, with no built-in tracks standing in", async () => {
  reset();
  let answer: (reply: z.output<typeof tracksListRpc.output>) => void = () => {};
  const task = taskView({ id: "tsk_1", title: "Flag stale tasks", stepId: "build" });
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [...daemonBoard([task]), on(projectsListRpc, () => ({ projects: [] })), on(tracksListRpc, () => new Promise((resolve) => (answer = resolve)))],
  });
  assert.ok(await screen.findByText("Loading…"));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(screen.queryByText("Loading…"), "still loading: the board has its tasks but not the tracks");
  assert.ok(!screen.queryByText("Flag stale tasks"));
  act(() => answer({ tracks: [...BUILTIN_TRACKS], errors: [], templates: TEMPLATES }));
  assert.ok(await screen.findByText("Flag stale tasks"));
});

test("with Feature deleted, New task starts on the first track", async () => {
  reset();
  const tracks = BUILTIN_TRACKS.filter((t) => t.id !== "feature");
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [...daemonBoard([]), on(projectsListRpc, () => ({ projects: [] })), on(tracksListRpc, () => ({ tracks, errors: [], templates: TEMPLATES }))],
  });
  await screen.findAllByText("New task");
  await waitFor(() => assert.ok(!screen.queryByText("Feature")));
  fireEvent.click(screen.getAllByText("New task").at(-1)!);
  assert.equal(newTaskDraft.current()?.trackId, "bugfix");
});

/** A track of its own, so its folds (module state) start fresh. */
let laneTrack = 0;
function renderLanes(tasks: (trackId: string) => TaskView[], props: PluginSurfaceProps = PROPS, extraTracks: Track[] = []) {
  reset();
  const id = `lanes-${++laneTrack}`;
  const feature = BUILTIN_TRACKS.find((t) => t.id === "feature")!;
  const tracks = [{ ...feature, id, name: "Lanes", template: "feature" }, ...extraTracks];
  const all = tasks(id);
  return renderWithClient(<BoardSurface {...props} />, {
    rpc: [
      ...daemonBoard(all),
      on(projectsListRpc, () => ({ projects: [] })),
      on(tracksListRpc, () => ({ tracks, errors: [], templates: TEMPLATES })),
      on(taskGetRpc, ({ id }) => ({ task: all.find((t) => t.id === id)!, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
      searchFake(all),
    ],
  });
}

const parked = (trackId: string) => [
  taskView({ id: "tsk_b", key: "FEAT-1", title: "Parked idea", trackId, stepId: "backlog" }),
  ...[1, 2, 3, 4, 5].map((i) =>
    taskView({ id: `tsk_d${i}`, key: `FEAT-${i + 1}`, title: `Shipped ${i}`, trackId, stepId: "done", updatedAt: `2026-10-0${i}T10:00:00.000Z`, ball: done }),
  ),
  taskView({ id: "tsk_w", key: "FEAT-9", title: "Building it", trackId, stepId: "build" }),
];

test("Done tasks stay off the board until Show done, in lanes and in the grid", async () => {
  renderLanes(parked);
  await screen.findByText("Building it");
  assert.ok(!screen.queryByText("Shipped 5"));
  fireEvent.click(screen.getByLabelText("Show done"));
  await screen.findByText("Shipped 5");
  fireEvent.click(screen.getByLabelText("Grid"));
  await screen.findByText("Shipped 5");
  fireEvent.click(screen.getByLabelText("Show done"));
  await waitFor(() => assert.ok(!screen.queryByText("Shipped 5")));
  assert.ok(screen.queryByText("Building it"));
});

test("a Done task whose action failed stays on the board with Show done off, so its Retry isn't lost", async () => {
  renderLanes((trackId) => [doneTask({ state: "failed" }, { trackId })]);
  await screen.findByText("Wrap me up");
});

test("Show done isn't offered when nothing is done", async () => {
  renderLanes((trackId) => [taskView({ id: "tsk_w", title: "Building it", trackId, stepId: "build" })]);
  await screen.findByText("Building it");
  assert.ok(!screen.queryByLabelText("Show done"));
});

test("with Show done, every lane step shows its cards, Backlog and Done included, with Done's newest three", async () => {
  renderLanes(parked);
  boardView.set({ showDone: true });
  await screen.findByText("Building it");
  assert.ok(screen.queryByText("Parked idea"));
  assert.ok(screen.queryByText("Shipped 5"));
  assert.ok(!screen.queryByText("Shipped 1"));
});

test("Done expands newest first and folds back, with one toggle", async () => {
  renderLanes(parked);
  boardView.set({ showDone: true });
  await screen.findByText("Building it");
  const shipped = () => within(screen.getByTestId("lane-step-done")).getAllByText(/^Shipped /).map((n) => (n as unknown as { textContent: string }).textContent);
  const expanded = (label: string) => (screen.getByLabelText(label) as unknown as ElementNode).getAttribute("aria-expanded");
  fireEvent.click(await screen.findByText("Show 2 more"));
  // The rest of the track's Done is fetched when asked for.
  await waitFor(() => assert.deepEqual(shipped(), ["Shipped 5", "Shipped 4", "Shipped 3", "Shipped 2", "Shipped 1"]));
  assert.ok(expanded("Show fewer") === "true");
  fireEvent.click(screen.getByText("Show fewer"));
  assert.deepEqual(shipped(), ["Shipped 5", "Shipped 4", "Shipped 3"]);
  assert.ok(expanded("Show 2 more") === "false");
});

test("a task an agent moves into Done flashes, though it leaves the poll", async () => {
  reset();
  boardView.set({ showDone: true });
  let all = [taskView({ id: "tsk_1", title: "Building it", stepId: "build" })];
  const { client } = renderWithClient(<BoardSurface {...PROPS} />, { rpc: [...daemonBoard(() => all), on(projectsListRpc, () => ({ projects: [] }))] });
  await screen.findByText("Building it");
  assert.ok(!screen.queryByTestId("card-flash"));
  all = [taskView({ id: "tsk_1", title: "Building it", stepId: "done", ball: done, updatedAt: "2026-12-01T10:00:00.000Z" })];
  await act(() => client.refetchQueries({ queryKey: ["multitrack", "board"], exact: true }));
  await waitFor(() => assert.ok(screen.queryByTestId("card-flash")));
});

// --- settled tasks: counted by the poll, fetched when shown (decision 33) ---

/** One live task and ten Done ones in a track of its own, and a second project with only Done tasks. */
const tenDone = (trackId: string) => [
  taskView({ id: "tsk_w", key: "FEAT-99", title: "Building it", trackId, stepId: "build" }),
  ...Array.from({ length: 10 }, (_, i) =>
    taskView({ id: `tsk_d${i}`, key: `FEAT-${i + 1}`, title: `Shipped ${i}`, trackId, stepId: "done", updatedAt: `2026-10-${String(i + 10)}T10:00:00.000Z`, ball: done }),
  ),
];
const settledAsks = (calls: { method: string; input: unknown }[]) => calls.filter((c) => c.method === "board.settled").map((c) => c.input);

for (const [name, layout] of [["lanes", "lanes"], ["grid", "grid"], ["the compact list", "compact"]] as const) {
  test(`${name}: Show done shows a track's newest three, "Show 7 more" from the counts, and pressing it fetches the track's rest`, async () => {
    const { calls } = renderLanes(tenDone, layout === "compact" ? COMPACT_PROPS : PROPS);
    if (layout !== "compact") boardView.set({ layout });
    await screen.findByText("Building it");
    assert.deepEqual(settledAsks(calls), [], "nothing settled is fetched with Show done off");
    boardView.set({ showDone: true });
    // Folded by default on compact, with its count from the counts.
    if (layout === "compact") fireEvent.click(await screen.findByRole("button", { name: "Done, 10 tasks" }));
    await screen.findByText("Shipped 9");
    assert.ok(screen.queryByText("Shipped 7"));
    assert.ok(!screen.queryByText("Shipped 6"));
    fireEvent.click(await screen.findByText("Show 7 more"));
    await screen.findByText("Shipped 0");
    const trackId = (settledAsks(calls)[1] as { trackId: string }).trackId;
    assert.deepEqual(settledAsks(calls), [{ kind: "done" }, { kind: "done", trackId }]);
    fireEvent.click(screen.getByText("Show fewer"));
    await waitFor(() => assert.ok(!screen.queryByText("Shipped 6")));
  });
}

test("the summary's done and the Show done chip come from the counts, without fetching a Done card", async () => {
  const { calls } = renderLanes(tenDone);
  await screen.findByText("Building it");
  await screen.findByText("10");
  assert.ok(screen.getAllByText((_, el) => /^1 waiting\s+·\s+10 done$/.test((el as unknown as { textContent: string | null } | null)?.textContent ?? "")).length > 0);
  assert.ok(screen.queryByLabelText("Show done"));
  assert.deepEqual(settledAsks(calls), []);
});

test("a search counts every task in scope, Done ones included, in its \"of Y\"", async () => {
  renderLanes(tenDone);
  await screen.findByText("Building it");
  await searched("building");
  await screen.findByText('Showing 1 of 11 tasks matching "building"');
});

test("a project whose tasks are all in Done keeps its chip, and its board doesn't read as empty", async () => {
  reset();
  const all = [
    taskView({ id: "tsk_1", title: "Building it", stepId: "build", projectPath: "/a", projectName: "alpha" }),
    taskView({ id: "tsk_2", title: "Shipped it", stepId: "done", ball: done, projectPath: "/b", projectName: "beta" }),
  ];
  renderWithClient(<BoardSurface {...PROPS} />, { rpc: [...daemonBoard(all), on(projectsListRpc, () => ({ projects: [] }))] });
  await screen.findByText("Building it");
  fireEvent.click(screen.getByRole("radio", { name: "beta" }));
  await waitFor(() => assert.ok(!screen.queryByText("Building it")));
  assert.ok(!screen.queryByText(/No tasks yet/));
  fireEvent.click(screen.getByLabelText("Show done"));
  await screen.findByText("Shipped it");
});

test("an empty lane step says so, Backlog included", async () => {
  renderLanes((trackId) => [taskView({ id: "tsk_w", key: "FEAT-9", title: "Building it", trackId, stepId: "build" })]);
  await screen.findByText("Building it");
  assert.ok(within(screen.getByTestId("lane-step-review")).queryByText("No tasks"));
  assert.ok(!within(screen.getByTestId("lane-step-build")).queryByText("No tasks"));
  assert.ok(within(screen.getByTestId("lane-step-backlog")).queryByText("No tasks"));
});

test("a lane step's header shows its kind as an icon and no gate", async () => {
  renderLanes(parked);
  await screen.findByText("Parked idea");
  const kinds = { backlog: "CircleDashed", build: "Bot", test: "User", done: "CircleCheck" };
  for (const [step, icon] of Object.entries(kinds)) assert.ok(within(screen.getByTestId(`lane-step-${step}`)).queryAllByTestId(`icon-${icon}`).length > 0, step);
  // Needs you and the task's own status say when a gate holds a task; the header leaves long names their room.
  assert.ok(!within(screen.getByTestId("lane-step-plan")).queryByText("· Approval"));
  assert.ok(!within(screen.getByTestId("lane-step-test")).queryByText("· You"));
});

/** The card's box: the element around its button. */
const cardBorder = (title: string) =>
  (screen.getByRole("button", { name: new RegExp(`^${title},`) }) as unknown as { parentElement: { style: { borderColor: string } } }).parentElement.style.borderColor;

test("the task open in the pane is outlined in its lane", async () => {
  renderLanes(parked);
  await screen.findByText("Building it");
  assert.ok(!cardBorder("Building it").startsWith("rgba(0, 0, 255"));
  fireEvent.click(screen.getByText("Building it"));
  await screen.findByLabelText("Close");
  assert.ok(cardBorder("Building it").startsWith("rgba(0, 0, 255"), cardBorder("Building it"));
  assert.ok(!cardBorder("Parked idea").startsWith("rgba(0, 0, 255"));
});

test("a desktop card's ⋯ opens the Move sheet, not the card", async () => {
  renderLanes(parked);
  await screen.findByText("Building it");
  fireEvent.click(screen.getByLabelText("Actions for Building it"));
  await screen.findByText("Move to");
  assert.ok(screen.getByLabelText("Archive"));
  assert.equal(boardView.get().task, null);
});

test("a lane's + sits in its Backlog step's header", async () => {
  renderLanes(parked);
  await screen.findByText("Parked idea");
  assert.ok(within(screen.getByTestId("lane-step-backlog")).queryByLabelText("New Lanes task"));
  assert.ok(!within(screen.getByTestId("lane-step-build")).queryByLabelText("New Lanes task"));
  assert.equal(screen.getAllByLabelText("New Lanes task").length, 1);
  assert.ok(!screen.queryByText("+ Add task"), "no dashed Add task block");
});

type LayoutNode = { __reactLayoutHandler?: (event: { nativeEvent: { layout: { x: number; y: number; width: number; height: number } } }) => void };

/** react-native-web hands a view's layout to the handler it keeps on the element; happy-dom never measures. */
function layout(testId: string, width: number) {
  const node = screen.getByTestId(testId) as unknown as LayoutNode;
  act(() => node.__reactLayoutHandler!({ nativeEvent: { layout: { x: 0, y: 0, width, height: 800 } } }));
}

test("a board narrower than 640 px shows its tracks as lists, while Needs you keeps its desktop rows", async () => {
  renderLanes((trackId) => [taskView({ ...asked, trackId }), taskView({ id: "tsk_w", key: "FEAT-9", title: "Building it", trackId, stepId: "build" })]);
  await screen.findByText("Building it");
  assert.ok(!screen.queryByLabelText("Move Building it"));
  layout("board-column", 500);
  assert.ok(screen.getByLabelText("Move Building it"), "the list's ⋯");
  assert.ok(!screen.queryByLabelText("New Lanes task"), "no per-track Add task");
  assert.ok(screen.getByText("Question"), "the desktop inbox row's label column");
  fireEvent.click(screen.getByLabelText("Move Building it"));
  assert.ok(await screen.findByText("Move to"));
  layout("board-column", 900);
  assert.ok(!screen.queryByLabelText("Move Building it"));
});

const ARCHIVE_TASKS: TaskView[] = [
  taskView({ id: "tsk_1", key: "FEAT-1", title: "Deploy step", stepId: "build", ball: { state: "idle", reason: "Waiting", since: null, message: null, questions: [], replyTo: null } }),
  taskView({
    id: "tsk_2",
    key: "FEAT-2",
    title: "Old spike",
    stepId: "build",
    archivedAt: "2026-10-02T10:00:00.000Z",
    ball: { state: "needs_me", reason: "Agent finished, your turn", since: "2026-10-01T08:00:00.000Z", message: null, questions: [], replyTo: null },
  }),
];

test("archived tasks are off the board, Needs you and the counts until Show archived, which shows them labelled but still not under Needs you", async () => {
  reset();
  renderSearchBoard(ARCHIVE_TASKS);
  await screen.findByText("Deploy step");
  assert.ok(!screen.queryByText("Old spike"));
  assert.ok(!screen.queryByTestId("inbox-row-tsk_2"));
  assert.ok(!screen.queryByText("needs you"));
  fireEvent.click(screen.getByLabelText("Show archived"));
  await screen.findByText("Old spike");
  assert.ok(screen.queryByText("Archived"));
  assert.ok(!screen.queryByTestId("inbox-row-tsk_2"));
  assert.ok(!screen.queryByText("needs you"));
});

test("shown archived tasks aren't in the track's or the step's count", async () => {
  reset();
  renderSearchBoard(ARCHIVE_TASKS);
  await screen.findByText("Deploy step");
  fireEvent.click(screen.getByLabelText("Show archived"));
  await screen.findByText("Old spike");
  assert.ok(!screen.queryByText("2"));
});

test("search finds an archived task only with Show archived on", async () => {
  reset();
  renderSearchBoard(ARCHIVE_TASKS);
  await screen.findByText("Deploy step");
  await searched("spike");
  assert.ok(screen.queryByText('No tasks match "spike"'));
  fireEvent.click(screen.getByLabelText("Show archived"));
  await screen.findByText("Old spike");
});

test("a search shows a settled match the poll doesn't carry, from the card the search sent; an archived one only with Show archived", async () => {
  reset();
  const shipped = taskView({ id: "tsk_9", key: "FEAT-9", title: "Shipped spike", stepId: "done", ball: { state: "done", reason: "Done", since: null, message: null, questions: [], replyTo: null } });
  const all = [...ARCHIVE_TASKS, shipped];
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [...daemonBoard(ARCHIVE_TASKS), on(projectsListRpc, () => ({ projects: [] })), searchFake(all)],
  });
  await screen.findByText("Deploy step");
  await searched("spike");
  assert.ok(await screen.findByText("Shipped spike"));
  assert.ok(!screen.queryByText("Old spike"));
  fireEvent.click(screen.getByLabelText("Show archived"));
  await screen.findByText("Old spike");
  assert.ok(screen.queryByText("Shipped spike"));
});

test("Show archived isn't offered when nothing is archived", async () => {
  reset();
  renderSearchBoard(ARCHIVE_TASKS.slice(0, 1));
  await screen.findByText("Deploy step");
  assert.ok(!screen.queryByLabelText("Show archived"));
});

type ElementNode = { style: { display: string }; getAttribute(name: string): string | null };
const isHidden = (node: unknown) => (node as ElementNode).style.display === "none" && (node as ElementNode).getAttribute("aria-hidden") === "true";

/** Two projects, and an archived task in the first. */
const VIEW_TASKS: TaskView[] = [
  taskView({ id: "tsk_a", key: "FEAT-1", title: "Alpha work", stepId: "build", projectPath: "/a", projectName: "alpha" }),
  taskView({ id: "tsk_b", key: "FEAT-2", title: "Beta work", stepId: "build", projectPath: "/b", projectName: "beta" }),
  taskView({ id: "tsk_c", key: "FEAT-3", title: "Old alpha", stepId: "build", projectPath: "/a", projectName: "alpha", archivedAt: "2026-10-02T10:00:00.000Z" }),
];

function renderViewBoard(props: PluginSurfaceProps = PROPS, tasks: () => Promise<TaskView[]> | TaskView[] = () => VIEW_TASKS) {
  return renderWithClient(<BoardSurface {...props} />, {
    rpc: [
      ...daemonBoard(tasks),
      on(projectsListRpc, () => ({ projects: [] })),
      on(taskGetRpc, ({ id }) => ({ task: VIEW_TASKS.find((t) => t.id === id)!, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
    ],
  });
}

type ScrollNode = { scrollTop: number; scroll(options: { top: number }): void; firstChild: LayoutNode };

/** Scrolls a board the way the browser does: the offset changes, then a scroll event. `height` 0 is a board the browser doesn't show. */
function scrollBoard(node: unknown, y: number, height = 600) {
  (node as ScrollNode).scrollTop = y;
  Object.defineProperty(node, "offsetHeight", { value: height, configurable: true });
  fireEvent.scroll(node as EventTarget);
}

/** Where the board scrolls itself to. */
function spyScroll(node: unknown): number[] {
  const tops: number[] = [];
  (node as ScrollNode).scroll = ({ top }) => void tops.push(top);
  return tops;
}

/** The board and its content are laid out, 800 px of 2000; happy-dom never measures. */
function contentLaidOut(node: unknown) {
  act(() => (node as ScrollNode & LayoutNode).__reactLayoutHandler!({ nativeEvent: { layout: { x: 0, y: 0, width: 900, height: 800 } } }));
  act(() => (node as ScrollNode).firstChild.__reactLayoutHandler!({ nativeEvent: { layout: { x: 0, y: 0, width: 900, height: 2000 } } }));
}

test("a new Tasks page shows the open task, the project filter and Show archived the last one had", async () => {
  reset();
  const first = renderViewBoard();
  await screen.findByText("Beta work");
  fireEvent.click(screen.getByLabelText("alpha"));
  fireEvent.click(screen.getByLabelText("Show archived"));
  fireEvent.click(screen.getByText("Alpha work"));
  await screen.findByLabelText("Close");
  first.unmount();
  renderViewBoard();
  await screen.findByText("Old alpha");
  assert.ok(!screen.queryByText("Beta work"));
  assert.ok((screen.getByRole("radio", { name: "alpha" }) as unknown as ElementNode).getAttribute("aria-checked") === "true");
  assert.ok((screen.getByRole("button", { name: "Show archived" }) as unknown as ElementNode).getAttribute("aria-pressed") === "true");
  await screen.findByLabelText("Close");
});

test("two Tasks pages mounted at once share the project filter and the open task", async () => {
  reset();
  renderViewBoard();
  renderViewBoard();
  await waitFor(() => assert.equal(screen.queryAllByText("Beta work").length, 2));
  fireEvent.click(screen.getAllByLabelText("beta")[1]!);
  assert.equal(screen.queryAllByText("Alpha work").length, 0);
  fireEvent.click(screen.getAllByText("Beta work")[0]!);
  await waitFor(() => assert.equal(screen.queryAllByLabelText("Close").length, 2));
});

test("only the Tasks page on top polls; the one under it refreshes once and polls again when it's back on top", async () => {
  reset();
  boardView.set({ task: "tsk_a" });
  // TanStack loads before the test DOM, so it takes the tests for a server and schedules no polling.
  environmentManager.setIsServer(() => false);
  // Only setInterval: waitFor polls with it, so this test settles on real time instead.
  mock.timers.enable({ apis: ["setInterval"] });
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  try {
    const under = renderViewBoard();
    const top = renderViewBoard();
    await settle();
    assert.equal(screen.queryAllByLabelText("Close").length, 2);
    // Polling only runs while focused; focusing refetches what's stale, so count from once that's in.
    act(() => focusManager.setFocused(true));
    await settle();
    const count = (page: { calls: { method: string }[] }) => ["board.get", "task.get"].map((m) => page.calls.filter((c) => c.method === m).length);
    const [underBefore, topBefore] = [count(under), count(top)];
    act(() => mock.timers.tick(3000));
    await settle();
    assert.deepEqual(count(top), topBefore.map((n) => n + 1));
    assert.deepEqual(count(under), underBefore);
    top.unmount();
    await settle();
    assert.deepEqual(count(under), underBefore.map((n) => n + 1), "refreshed once back on top");
    act(() => mock.timers.tick(3000));
    await settle();
    assert.deepEqual(count(under), underBefore.map((n) => n + 2));
  } finally {
    mock.timers.reset();
    environmentManager.setIsServer(() => true);
  }
});

test("a task outside the board still polls while a Tasks page is mounted", async () => {
  reset();
  renderViewBoard();
  await screen.findByText("Beta work");
  const { client } = renderHookWithClient(() => useTaskDetail("tsk_a"), { rpc: [on(taskGetRpc, () => ({ task: VIEW_TASKS[0]!, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }))] });
  const query = client.getQueryCache().find({ queryKey: ["multitrack", "task", "tsk_a"] })!;
  assert.deepEqual(query.observers.map((o) => (o.options.refetchInterval as (q: typeof query) => number | false)(query)), [3000]);
});

test("a new Tasks page scrolls to where the last one was, once its tasks have loaded", async () => {
  reset();
  const first = renderViewBoard();
  await screen.findByText("Beta work");
  scrollBoard(screen.getByTestId("board-scroll"), 300);
  first.unmount();
  let loaded!: () => void;
  const loading = new Promise<void>((resolve) => (loaded = resolve));
  renderViewBoard(PROPS, async () => {
    await loading;
    return VIEW_TASKS;
  });
  const node = await screen.findByTestId("board-scroll");
  const tops = spyScroll(node);
  contentLaidOut(node);
  assert.deepEqual(tops, [], "nothing to scroll to before the tasks are in");
  loaded();
  await screen.findByText("Beta work");
  contentLaidOut(node);
  assert.equal(tops.at(-1), 300);
  const tries = tops.length;
  contentLaidOut(node);
  assert.equal(tops.length, tries, "once it's there, it stays put");
});

test("a new page whose content is still too short to reach the offset gets there as it grows, without storing where it was clamped", async () => {
  reset();
  const first = renderViewBoard();
  await screen.findByText("Beta work");
  scrollBoard(screen.getByTestId("board-scroll"), 300);
  first.unmount();
  renderViewBoard();
  await screen.findByText("Beta work");
  const node = await screen.findByTestId("board-scroll");
  const tops = spyScroll(node);
  const lay = (target: LayoutNode, height: number) => act(() => target.__reactLayoutHandler!({ nativeEvent: { layout: { x: 0, y: 0, width: 900, height } } }));
  lay(node as unknown as LayoutNode, 800);
  lay((node as unknown as ScrollNode).firstChild, 1000);
  // The browser clamps to the 200 px there is, and says so.
  await new Promise((resolve) => setTimeout(resolve, 50));
  scrollBoard(node, 200);
  lay((node as unknown as ScrollNode).firstChild, 2000);
  assert.equal(tops.at(-1), 300);
});

test("a page Paseo hides on the way out doesn't store the 0 it reports", async () => {
  reset();
  const first = renderViewBoard();
  await screen.findByText("Beta work");
  const old = screen.getByTestId("board-scroll");
  scrollBoard(old, 300);
  // react-native-web passes on one scroll event per `scrollEventThrottle`.
  await new Promise((resolve) => setTimeout(resolve, 50));
  scrollBoard(old, 0, 0);
  first.unmount();
  renderViewBoard();
  const node = await screen.findByTestId("board-scroll");
  const tops = spyScroll(node);
  await screen.findByText("Beta work");
  contentLaidOut(node);
  assert.equal(tops.at(-1), 300);
});

test("a page underneath doesn't overwrite where the page showing is scrolled to", async () => {
  reset();
  const older = renderViewBoard();
  const newer = renderViewBoard();
  await waitFor(() => assert.equal(screen.queryAllByText("Beta work").length, 2));
  const [below, top] = screen.getAllByTestId("board-scroll");
  scrollBoard(top, 300);
  scrollBoard(below, 50);
  older.unmount();
  newer.unmount();
  renderViewBoard();
  const node = await screen.findByTestId("board-scroll");
  const tops = spyScroll(node);
  await screen.findByText("Beta work");
  contentLaidOut(node);
  assert.equal(tops.at(-1), 300);
});

test("compact: back from a task screen lands where the board was scrolled, whatever the covered board reported", async (t) => {
  reset();
  t.after(setHost(fakeClientContext().client));
  renderViewBoard(COMPACT_PROPS);
  await screen.findByText("Beta work");
  const node = screen.getByTestId("board-scroll");
  scrollBoard(node, 300);
  fireEvent.click(screen.getByText("Beta work"));
  // What the task screen does as it mounts over this page.
  let uncover = () => {};
  act(() => {
    uncover = boardView.addPage({});
  });
  // react-native-web reports the end of the 300 scroll 100 ms on, while the board is covered; then
  // a web scroll view hidden with `display: none` drops its offset.
  await new Promise((resolve) => setTimeout(resolve, 150));
  scrollBoard(node, 0);
  assert.equal(boardView.scroll.y, 300);
  act(() => uncover());
  const tops = spyScroll(node);
  contentLaidOut(node);
  assert.equal(tops.at(-1), 300);
});

for (const [name, props] of [["wide", PROPS], ["compact (a window narrowed with the pane open)", COMPACT_PROPS]] as const) {
  test(`${name}: See more in the pane opens the doc screen and keeps the pane and its Close`, async (t) => {
    reset();
    const fake = fakeClientContext();
    t.after(setHost(fake.client));
    const task = taskView({ id: "tsk_1", key: "FEAT-9", title: "Beta work", stepId: "build", description: "Spec" });
    const reporter: TaskAgentView = { agentId: "agt_1", stepId: "build", role: "step", hook: null, title: null, state: "finished", stateAt: "2026-10-01T10:00:00.000Z", startedAt: "2026-10-01T10:00:00.000Z", lastMessage: null, outcome: null, report: { kind: "done", message: "All built" }, reportAt: "2026-10-01T10:00:00.000Z" };
    boardView.set({ task: "tsk_1" });
    renderWithClient(<BoardSurface {...props} />, {
      rpc: [
        ...daemonBoard([task]),
        on(projectsListRpc, () => ({ projects: [] })),
        on(taskGetRpc, () => ({ task, agents: [reporter], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
      ],
    });
    assert.ok(await screen.findByLabelText("Close"));
    fireEvent.click(await screen.findByLabelText("Read the full report"));
    assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_1", key: "FEAT-9", doc: "report" } }]);
    assert.equal(boardView.get().task, "tsk_1");
    assert.ok(screen.getByLabelText("Close"));
    assert.ok(!screen.queryByRole("tab", { name: "Latest report" }));
  });
}

test("back from the track editor, the board lands where it was scrolled", async () => {
  reset();
  renderViewBoard();
  await screen.findByText("Beta work");
  scrollBoard(screen.getByTestId("board-scroll"), 300);
  // react-native-web reports a scroll again 100 ms after it ends, read off the node the scroll started on.
  // Once the editor unmounts that node, this fake one still says 300, which a browser's detached node wouldn't,
  // and the board coming back would take it for you scrolling. So the scroll ends before the editor opens.
  await act(() => new Promise((resolve) => setTimeout(resolve, 110)));
  fireEvent.click(screen.getAllByLabelText("Edit Feature track")[0]!);
  fireEvent.click(await screen.findByLabelText("← Tasks"));
  const node = await screen.findByTestId("board-scroll");
  // react-native-web reports the scroll's end 100 ms after it, here after the board is back but before its layout.
  await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
  const tops = spyScroll(node);
  // Laid out well after that report would have come, the moment the test used to fail on only now and then.
  await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
  contentLaidOut(node);
  assert.equal(tops.at(-1), 300);
});

test("typing a search doesn't re-render the board, and so its cards, until the search lands", async () => {
  reset();
  // The board reads `layout.compact` on every render; a card renders only as part of the board.
  let renders = 0;
  const layout = {
    platform: "web",
    get compact() {
      renders++;
      return false;
    },
  };
  renderSearchBoard(SEARCH_TASKS, { ...PROPS, layout } as PluginSurfaceProps);
  await screen.findByText("Compare queues");
  // The first keystroke fades the board while the search is on its way.
  search("d");
  const typing = renders;
  search("de");
  search("dep");
  search("deploy");
  assert.equal(renders, typing);
  await waitFor(() => assert.ok(!screen.queryByText("Compare queues")));
  assert.ok(renders > typing);
});

test("the gear beside New task opens Multitrack's settings", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  renderBoard();
  fireEvent.click(await screen.findByLabelText("Multitrack settings"));
  assert.deepEqual(fake.settings, ["sessions"]);
});

test("a project file that failed to load links to the settings screen", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [on(boardGetRpc, () => ({ ...board([]), recipeErrors: [{ file: "/repo/.paseo/multitrack.yaml", error: "deploy.command: required" }] })), on(projectsListRpc, () => ({ projects: [] }))],
  });
  assert.ok(await screen.findByText("Project file /repo/.paseo/multitrack.yaml: deploy.command: required"));
  fireEvent.click(screen.getByLabelText("Open Multitrack's settings"));
  assert.deepEqual(fake.settings, ["sessions"]);
});

const UNAVAILABLE = [
  { kind: "missing", heading: "Multitrack's database is missing" },
  { kind: "broken", heading: "Multitrack's database can't be opened" },
  { kind: "tracks", heading: "The tracks can't be loaded" },
] as const;

function renderUnavailable(kind: (typeof UNAVAILABLE)[number]["kind"], newestBackup = true, script = true) {
  const today = new Date();
  today.setHours(2, 1, 0, 0);
  const fail = () => Promise.reject(new Error("Request failed: Multitrack's database can't be opened requestType=plugin.rpc.invoke.request code=handler_error"));
  return renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      on(trackerStatusRpc, () => ({
        kind,
        dataDir: "/home/me/.paseo/plugin-data/multitrack",
        dbPath: "/home/me/.paseo/plugin-data/multitrack/tracker.db",
        backupsDir: "/home/me/.paseo/plugin-data/multitrack/backups",
        ...(script ? { restoreScript: "/home/me/.paseo/plugins/multitrack/scripts/restore-tracker.mjs" } : {}),
        ...(newestBackup ? { newestBackup: { name: "20261028T020100Z-daily", kind: "daily" as const, time: today.toISOString(), tasks: 6 } } : {}),
        ...(kind === "missing" ? {} : { detail: "file is not a database" }),
      })),
      on(boardGetRpc, fail),
      on(tracksListRpc, fail),
      on(projectsListRpc, fail),
    ],
  });
}

for (const { kind, heading } of UNAVAILABLE) {
  test(`a tracker that's ${kind} shows the tracker-unavailable card instead of the board`, async () => {
    renderUnavailable(kind);
    await waitFor(() => assert.ok(screen.queryByText(heading)));
    assert.ok(screen.queryByText("Today, 2:01 AM · daily · 6 tasks"));
    assert.ok(screen.queryByText("node /home/me/.paseo/plugins/multitrack/scripts/restore-tracker.mjs 20261028T020100Z-daily"));
    assert.ok(screen.queryByRole("button", { name: "Copy the restore command" }));
    assert.ok(screen.queryByText("/home/me/.paseo/plugin-data/multitrack/tracker.db"));
    assert.ok(!screen.queryByText(/No tasks yet/));
    assert.ok(!screen.queryByRole("button", { name: "New task" }));
    assert.ok(!screen.queryByText(/requestType=/), "Paseo's error wrapper isn't shown");
  });
}

test("until the tracker status answers, the page doesn't show the board's New task", async () => {
  let answer!: (status: { kind: "broken"; dataDir: string; dbPath: string; backupsDir: string; detail: string }) => void;
  const fail = () => Promise.reject(new Error("tracker broken"));
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [on(trackerStatusRpc, () => new Promise((resolve) => (answer = resolve))), on(boardGetRpc, fail), on(tracksListRpc, fail), on(projectsListRpc, fail)],
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.ok(!screen.queryByRole("button", { name: "New task" }));
  await act(async () => answer({ kind: "broken", dataDir: "/d", dbPath: "/d/tracker.db", backupsDir: "/d/backups", detail: "file is not a database" }));
  await waitFor(() => assert.ok(screen.queryByText("Multitrack's database can't be opened")));
});

test("a tracker status that can't be read keeps the board while it is read again", async () => {
  reset();
  let reads = 0;
  const { client } = renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      on(trackerStatusRpc, () => (reads++ === 0 ? Promise.reject(new Error("status unreadable")) : new Promise(() => {}))),
      on(boardGetRpc, () => board([taskView({ id: "tsk_1", title: "Alpha work", stepId: "build" })])),
      on(projectsListRpc, () => ({ projects: [] })),
    ],
  });
  await screen.findByText("Alpha work");
  await act(async () => void client.refetchQueries());
  await waitFor(() => assert.equal(reads, 2));
  assert.ok(screen.queryByText("Alpha work"));
});

test("a missing database says nothing was deleted and how to start fresh on purpose", async () => {
  renderUnavailable("missing");
  await waitFor(() => assert.ok(screen.queryByText(/Nothing was deleted/)));
  assert.ok(screen.queryByText("To start fresh on purpose, move /home/me/.paseo/plugin-data/multitrack aside."));
  assert.ok(!screen.queryByRole("button", { name: "Details" }), "no technical error to fold");
});

test("a database ahead of the code says a newer plugin upgraded it, offers both ways out and names the unknown migrations", async () => {
  const today = new Date();
  today.setHours(2, 1, 0, 0);
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      on(trackerStatusRpc, () => ({
        kind: "ahead" as const,
        dataDir: "/home/me/.paseo/plugin-data/multitrack",
        dbPath: "/home/me/.paseo/plugin-data/multitrack/tracker.db",
        backupsDir: "/home/me/.paseo/plugin-data/multitrack/backups",
        restoreScript: "/home/me/.paseo/plugins/multitrack/scripts/restore-tracker.mjs",
        newestBackup: { name: "20261115T000000Z-pre-migration-baseline", kind: "pre-migration" as const, time: today.toISOString(), tasks: 6 },
        detail: "Migrations this plugin doesn't know: desk-actions",
      })),
      on(boardGetRpc, () => Promise.reject(new Error("ahead"))),
    ],
  });
  await waitFor(() => assert.ok(screen.queryByText("A newer version of the plugin upgraded the database")));
  assert.ok(screen.queryByText("Nothing was written to it. Update the plugin again, or restore the pre-migration backup taken just before that upgrade, which loses what changed since."));
  assert.ok(screen.queryByText("node /home/me/.paseo/plugins/multitrack/scripts/restore-tracker.mjs 20261115T000000Z-pre-migration-baseline"));
  assert.ok(!screen.queryByText(/start fresh/));
  assert.ok(!screen.queryByText(/Nothing was deleted/));
  fireEvent.click((await screen.findByRole("button", { name: "Details" })) as never);
  assert.ok(screen.queryByText("Migrations this plugin doesn't know: desk-actions"));
});

test("a database in the older format says this plugin can't open it and which version can", async () => {
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      on(trackerStatusRpc, () => ({
        kind: "older" as const,
        dataDir: "/d",
        dbPath: "/d/tracker.db",
        backupsDir: "/d/backups",
        detail: "older format, can't be opened by this plugin: old-format version 30",
      })),
      on(boardGetRpc, () => Promise.reject(new Error("older"))),
    ],
  });
  await waitFor(() => assert.ok(screen.queryByText("Multitrack's database is in an older format")));
  assert.ok(screen.queryByText(/This version of the plugin can't open it\. A version-30 database opens with the plugin at commit b4e7e48 or earlier/));
  assert.ok(!screen.queryByText(/start fresh/));
  assert.ok(!screen.queryByText(/Nothing was deleted/));
});

test("a database that can't be opened keeps its technical error behind Details", async () => {
  renderUnavailable("broken");
  const details = (await screen.findByRole("button", { name: "Details" })) as unknown as EventTarget & { getAttribute(name: string): string | null };
  assert.ok(details.getAttribute("aria-expanded") === "false", "folded at first");
  fireEvent.click(details as never);
  assert.ok(details.getAttribute("aria-expanded") === "true");
  assert.ok(screen.queryByText("file is not a database"));
});

test("without a backup the card says so and gives the command that lists backups", async () => {
  renderUnavailable("missing", false);
  await waitFor(() => assert.ok(screen.queryByText(/No backup yet/)));
  assert.ok(screen.queryByText("node /home/me/.paseo/plugins/multitrack/scripts/restore-tracker.mjs"));
});

test("the restore command quotes a script path the shell would split", () => {
  assert.equal(shellArg("/home/me/.paseo/plugins/multitrack/scripts/restore-tracker.mjs"), "/home/me/.paseo/plugins/multitrack/scripts/restore-tracker.mjs");
  assert.equal(shellArg("/Users/Jo Doe/.paseo/restore-tracker.mjs"), "'/Users/Jo Doe/.paseo/restore-tracker.mjs'");
  assert.equal(shellArg("/Users/O'Neil/restore-tracker.mjs"), "'/Users/O'\\''Neil/restore-tracker.mjs'");
});

function createAndStart(answer: { startError: string | null }) {
  reset();
  newTaskDraft.setStartNow(true);
  const created = taskView({ id: "tsk_2", key: "FEAT-2", title: "Snooze stale tasks", trackId: "feature", stepId: "define", projectPath: "/repo", workspaceId: "wks_2" });
  const opened: string[] = [];
  const navigation = { openAgent: ({ agentId }: { agentId: string }) => void opened.push(agentId), openWorkspace: () => {} } as PluginSurfaceProps["navigation"];
  renderWithClient(<BoardSurface {...PROPS} navigation={navigation} />, {
    rpc: [
      ...daemonBoard([taskView({ id: "tsk_1", title: "Flag stale tasks", stepId: "build", projectPath: "/repo" })]),
      on(projectsListRpc, () => ({ projects: [{ path: "/repo", name: "repo" }] })),
      on(taskGetRpc, () => ({ task: created, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
      on(attachmentListRpc, () => ({ attachments: [] })),
      on(taskCreateRpc, () => ({ task: created, started: answer.startError ? null : { agentId: "agt_1", workspaceId: "wks_2" }, startError: answer.startError })),
    ],
  });
  return opened;
}

async function fillAndCreate() {
  fireEvent.click(await screen.findByLabelText("New task"));
  fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Snooze stale tasks" } });
  fireEvent.click(await screen.findByLabelText("Create and start"));
}

test("Create and start shows the task's page in the pane and opens no session", async () => {
  const opened = createAndStart({ startError: null });
  await fillAndCreate();
  assert.ok(await screen.findByTestId("your-move"));
  assert.deepEqual(opened, []);
  newTaskDraft.setStartNow(false);
});

test("a Create and start that failed says so on the task's page", async () => {
  const opened = createAndStart({ startError: "provider offline" });
  await fillAndCreate();
  assert.ok(await screen.findByText(/Task created, but .* didn't start: provider offline/));
  assert.deepEqual(opened, []);
  newTaskDraft.setStartNow(false);
});

function compactCreate(answer: { startError: string | null }) {
  reset();
  newTaskDraft.setStartNow(true);
  const fake = fakeClientContext();
  const created = taskView({ id: "tsk_2", key: "FEAT-2", title: "Snooze stale tasks", stepId: "define", projectPath: "/repo" });
  const navigation = { openAgent: () => assert.fail("no start opens the session"), openWorkspace: () => {} };
  const result = renderWithClient(<BoardSurface {...COMPACT_PROPS} navigation={navigation} />, {
    rpc: [
      ...daemonBoard([taskView({ id: "tsk_1", title: "Flag stale tasks", stepId: "build", projectPath: "/repo" })]),
      on(projectsListRpc, () => ({ projects: [{ path: "/repo", name: "repo" }] })),
      on(attachmentListRpc, () => ({ attachments: [] })),
      on(taskCreateRpc, () => ({ task: created, started: answer.startError ? null : { agentId: "agt_1", workspaceId: "wks_2" }, startError: answer.startError })),
    ],
  });
  return { fake, ...result };
}

test("compact: Create and start opens the new task's screen with its key and returns the board to the list", async (t) => {
  const { fake } = compactCreate({ startError: null });
  t.after(setHost(fake.client));
  await fillAndCreate();
  await waitFor(() => assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_2", key: "FEAT-2" } }]));
  assert.equal(boardView.get().task, null);
  assert.ok(await screen.findByText("Flag stale tasks"), "the form is gone, so back lands on the list");
  newTaskDraft.setStartNow(false);
});

test("compact: a Create and start that failed passes why to the task screen", async (t) => {
  const { fake } = compactCreate({ startError: "provider offline" });
  t.after(setHost(fake.client));
  await fillAndCreate();
  await waitFor(() => assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_2", key: "FEAT-2", startError: "provider offline" } }]));
  newTaskDraft.setStartNow(false);
});

test("New follow-up on a task's pane opens New task over it, and Create links the new task back", async () => {
  reset();
  const origin = taskView({ id: "tsk_1", key: "FEAT-1", title: "Flag stale tasks", stepId: "build", projectPath: "/repo" });
  const { calls } = renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      ...daemonBoard([origin]),
      on(projectsListRpc, () => ({ projects: [{ path: "/repo", name: "repo" }] })),
      on(taskGetRpc, () => ({ task: origin, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
      on(attachmentListRpc, () => ({ attachments: [] })),
      on(draftDiscardRpc, () => ({ ok: true as const })),
      on(taskCreateRpc, ({ title }) => ({ task: taskView({ id: "tsk_2", key: "FEAT-2", title }) })),
    ],
  });
  fireEvent.click(await screen.findByText("Flag stale tasks"));
  fireEvent.click(await screen.findByLabelText("More"));
  fireEvent.click(screen.getByLabelText("New follow-up…"));
  fireEvent.change(await screen.findByLabelText("Title"), { target: { value: "Snooze stale tasks" } });
  fireEvent.click(screen.getByLabelText("Create task"));
  await waitFor(() => {
    const input = calls.find((c) => c.method === "task.create")?.input as { description: string; originTaskId?: string; projectPath: string } | undefined;
    assert.deepEqual(input && [input.description, input.originTaskId, input.projectPath], ["Follow-up of FEAT-1", "tsk_1", "/repo"]);
  });
});

test("compact: Answer on a Needs you row opens the task screen too", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  renderNeedsYou(true);
  fireEvent.click(await screen.findByLabelText("Answer"));
  assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: asked.id, key: asked.key } }]);
  assert.equal(boardView.get().task, null);
});

test("compact: a card opens the task screen with the task's key, and no pane", async (t) => {
  reset();
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  const task = taskView({ id: "tsk_1", key: "FEAT-9", title: "Beta work", stepId: "build" });
  renderWithClient(<BoardSurface {...COMPACT_PROPS} />, { rpc: [...daemonBoard([task]), on(projectsListRpc, () => ({ projects: [] }))] });
  fireEvent.click(await screen.findByText("Beta work"));
  assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_1", key: "FEAT-9" } }]);
  assert.equal(boardView.get().task, null);
  assert.ok(!screen.queryByLabelText("Close"));
});

test("without the plugin's folder the card names the script there", async () => {
  renderUnavailable("missing", false, false);
  await waitFor(() => assert.ok(screen.queryByText(/No backup yet/)));
  assert.ok(screen.queryByText("node <plugin folder>/scripts/restore-tracker.mjs"));
  assert.ok(screen.queryByText(/paseo plugin ls multitrack --json/));
});

test("a track that merges on its own offers no New task: its lane has no +, and the empty tracks' links leave it out", async () => {
  const quick = BUILTIN_TRACKS.find((t) => t.id === "quick")!;
  const deps: Track = { ...quick, id: "deps", name: "Deps", merges: true };
  const empty: Track = { ...quick, id: "empty-quick", name: "Spare" };
  renderLanes((trackId) => [...parked(trackId), taskView({ id: "tsk_dep", key: "DEPS-1", title: "Bump vite", trackId: "deps", stepId: "build" })], PROPS, [deps, empty]);
  await screen.findByText("Bump vite");
  assert.ok(screen.getByLabelText("New Lanes task"));
  assert.ok(!screen.queryByLabelText("New Deps task"));
  assert.ok(screen.getByText("+ Spare"));
  assert.ok(!screen.queryByText("+ Deps"));
});

test("a lane of a track that merges on its own says so in its header, explained on hover", async () => {
  const quick = BUILTIN_TRACKS.find((t) => t.id === "quick")!;
  renderLanes((trackId) => [...parked(trackId), taskView({ id: "tsk_dep", key: "DEPS-1", title: "Bump vite", trackId: "deps", stepId: "build" })], PROPS, [{ ...quick, id: "deps", name: "Deps", merges: true }]);
  await screen.findByText("Bump vite");
  const labels = screen.getAllByText("Merges on its own");
  assert.equal(labels.length, 1, "only the track that merges");
  assert.match((labels[0] as unknown as { getAttribute(n: string): string | null }).getAttribute("title") ?? "", /with nobody looking/);
});

test("an empty track that merges on its own is listed by name, without a link to create a task there", async () => {
  const quick = BUILTIN_TRACKS.find((t) => t.id === "quick")!;
  renderLanes(parked, PROPS, [{ ...quick, id: "deps", name: "Deps", merges: true }]);
  await screen.findByText("Parked idea");
  assert.ok(screen.getByText("Deps"));
  assert.ok(!screen.queryByText("+ Deps"));
});
