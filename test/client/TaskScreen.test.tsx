import { test } from "node:test";
import assert from "node:assert/strict";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { boardView } from "../../client/board-state.ts";
import { readTaskScreen, setHost, taskScreen, taskScreenTitle } from "../../client/host.ts";
import { newTaskDraft } from "../../client/new-task-draft.ts";
import { TaskScreen } from "../../client/TaskScreen.tsx";
import { scriptOutputRpc, taskArchiveRpc, taskDeleteRpc, taskGetRpc, tracksListRpc, type TaskAgentView, type TaskView } from "../../shared/rpc.ts";
import { BACKLOG, DONE } from "../../shared/tracks.ts";
import { fakeClientContext } from "./fake-plugin/context.ts";
import { THEME, card, taskView } from "./fixtures.ts";
import { act, fireEvent, on, renderWithClient, screen, waitFor, within, type RpcFake } from "./render.tsx";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";

const COMPACT = { compact: true, platform: "web" } as PluginScreenProps["layout"];
const WIDE = { compact: false, platform: "web" } as PluginScreenProps["layout"];

const detail = (task: Partial<TaskView> = {}, agents: TaskAgentView[] = []) => ({
  task: taskView({ id: "tsk_1", key: "FEAT-234", title: "Playlist import", stepId: "backlog", ...task }),
  agents,
  events: [],
  attachments: [],
  snapshot: null,
  hooks: [],
  suggestions: [],
});

function props(params: Record<string, string> = { taskId: "tsk_1", key: "FEAT-234" }, layout = COMPACT): PluginScreenProps {
  return { theme: THEME, host: { id: "local", label: "Local" }, layout, params } as PluginScreenProps;
}

function renderScreen({ data = detail(), rpc = [], params, layout }: { data?: ReturnType<typeof detail> | (() => ReturnType<typeof detail>); rpc?: RpcFake[]; params?: Record<string, string>; layout?: PluginScreenProps["layout"] } = {}) {
  return renderWithClient(<TaskScreen {...props(params, layout)} />, {
    rpc: [on(taskGetRpc, () => (typeof data === "function" ? data() : data)), ...rpc],
  });
}

const needsReview: TaskView["ball"] = { state: "needs_me", reason: "Your review", since: null, message: null, questions: [], replyTo: null };

test("the title of Paseo's top row is the task's key, or Task with none", () => {
  assert.equal(taskScreenTitle({ taskId: "tsk_1", key: "FEAT-234" }), "FEAT-234");
  assert.equal(taskScreenTitle({ taskId: "tsk_1" }), "Task");
});

test("a doc screen's params carry the tab, the edit flag and the session it was opened from", () => {
  const read = (target: Parameters<typeof taskScreen>[0]) => readTaskScreen(taskScreen(target).params ?? {});
  assert.deepEqual(read({ id: "tsk_1", key: "FEAT-234" }), { doc: null, from: null });
  assert.deepEqual(taskScreen({ id: "tsk_1", key: "FEAT-234", doc: { tab: "report" } }).params, { taskId: "tsk_1", key: "FEAT-234", doc: "report" });
  assert.deepEqual(read({ id: "tsk_1", doc: { tab: "output" } }).doc, { tab: "output", edit: false });
  assert.deepEqual(read({ id: "tsk_1", doc: { tab: "definition", edit: true }, from: { workspaceId: "wks_1", agentId: "agt_1" } }), {
    doc: { tab: "definition", edit: true },
    from: { workspaceId: "wks_1", agentId: "agt_1" },
  });
  // They come from the URL, so anything else falls back rather than throws.
  assert.deepEqual(readTaskScreen({ taskId: "tsk_1", doc: "nonsense", workspaceId: "wks_1" }), { doc: { tab: "definition", edit: false }, from: { workspaceId: "wks_1" } }, "the Task panel knows only its workspace");
});

test("the screen has no Close and no back link of its own, only More in its pinned row", async () => {
  renderScreen();
  assert.ok(await screen.findByText("Playlist import"));
  assert.ok(!screen.queryByLabelText("Close"));
  assert.ok(!screen.queryByRole("button", { name: /^Back/ }));
  assert.ok(screen.getByLabelText("More"));
});

test("the decision's buttons sit in the dock while the page scrolls", async () => {
  renderScreen({ data: detail({ stepId: "test", ball: needsReview }) });
  await screen.findByText("Playlist import");
  const dock = await screen.findByTestId("dock");
  assert.ok(within(dock).getAllByRole("button").length > 0);
  const scroll = screen.getByTestId("task-page-scroll") as unknown as { contains(node: unknown): boolean };
  assert.ok(!scroll.contains(dock));
});

test("New session, Move to step and Definition each sit under ‹ KEY, with no dock", async () => {
  renderScreen({ data: detail({ stepId: "test", ball: needsReview }) });
  await screen.findByTestId("dock");
  for (const open of [() => fireEvent.click(screen.getByLabelText("New session…")), () => fireEvent.click(screen.getByLabelText("Move to step…"))]) {
    fireEvent.click(screen.getByLabelText("More"));
    open();
    assert.ok(await screen.findByLabelText("Back to FEAT-234"));
    assert.ok(!screen.queryByTestId("dock"));
    fireEvent.click(screen.getByLabelText("Back to FEAT-234"));
    await screen.findByTestId("dock");
  }
  fireEvent.click(screen.getByText("Definition"));
  assert.ok(await screen.findByLabelText("Back to FEAT-234"));
  assert.ok(!screen.queryByTestId("dock"));
});

test("See more opens the doc screen for the task, and leaves the task screen as it is", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  renderScreen({ data: reported() });
  fireEvent.click(await screen.findByLabelText("Read the full report"));
  assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_1", key: "FEAT-234", doc: "report" } }]);
  assert.ok(screen.getByLabelText("More"));
  assert.ok(!screen.queryByTestId("task-doc"));
});
const reporter: TaskAgentView = { agentId: "agt_1", stepId: "build", role: "step", hook: null, title: null, state: "finished", stateAt: "2026-10-01T10:00:00.000Z", startedAt: "2026-10-01T10:00:00.000Z", lastMessage: null, outcome: null, report: { kind: "done", message: "All built" }, reportAt: "2026-10-01T10:00:00.000Z" };
const reported = () => detail({ stepId: "build", description: "Spec" }, [reporter]);
const docParams = (doc: Record<string, string> = { doc: "report" }) => ({ taskId: "tsk_1", key: "FEAT-234", ...doc });
const theDoc = () => within(screen.getByTestId("task-doc"));
const docShown = () => screen.findByTestId("task-doc");

test("a doc screen on a wide layout shows the doc at its tab with the task pane beside it, and no back link or Close of their own", async () => {
  renderScreen({ data: reported(), params: docParams(), layout: WIDE });
  assert.ok(await screen.findByRole("tab", { name: "Latest report" }));
  assert.ok(theDoc().getByText("All built"), "on its Latest report tab");
  assert.ok(!theDoc().queryByText("Spec"));
  assert.ok(screen.getByLabelText("More"), "the task pane is beside the doc");
  assert.ok(!screen.queryByLabelText("Close"));
  assert.ok(!screen.queryByLabelText("← Back"));
  assert.ok(!screen.queryByLabelText("Back to FEAT-234"));
});

test("the pane's See more switches the doc beside it to the Latest report, without a new screen", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  renderScreen({ data: reported(), params: docParams({ doc: "definition" }), layout: WIDE });
  assert.ok(await screen.findByRole("tab", { name: "Latest report" }));
  assert.ok(!theDoc().queryByText("All built"));
  fireEvent.click(screen.getByLabelText("Read the full report"));
  assert.ok(await theDoc().findByText("All built"));
  assert.ok(fake.screens.length === 0);
});

test("a doc screen opened with edit opens in the Definition editor, and a request from the pane keeps the draft", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  renderScreen({ data: reported(), params: docParams({ doc: "definition", edit: "1" }), layout: WIDE });
  await docShown();
  const title = await theDoc().findByLabelText("Title");
  fireEvent.change(title, { target: { value: "Playlist import v2" } });
  fireEvent.click(screen.getByLabelText("Read the full report"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.ok((theDoc().getByLabelText("Title") as unknown as { value: string }).value === "Playlist import v2");
  assert.ok(!theDoc().queryByText("All built"));
});

test("on a doc screen opened from a session, the pane tags that session This session", async () => {
  renderScreen({ data: detail({ stepId: "build", workspaceId: "wks_1" }, [reporter]), params: docParams({ doc: "report", workspaceId: "wks_1", agentId: "agt_1" }), layout: WIDE });
  fireEvent.click(await screen.findByLabelText(/Show 1 session/));
  const here = (await screen.findByLabelText(/session, open here/)) as unknown as { getAttribute(n: string): string | null };
  assert.ok(here.getAttribute("aria-disabled") === "true", "the session open here can't be opened again");
  assert.ok(here.getAttribute("aria-current") === "true", "the session open here is announced as current");
  assert.ok(within(screen.getByTestId("session-rail")).getByText("This session"));
});

test("on a doc screen opened from the board, no session is This session", async () => {
  renderScreen({ data: detail({ stepId: "build", workspaceId: "wks_1" }, [reporter]), params: docParams(), layout: WIDE });
  await docShown();
  fireEvent.click(await screen.findByLabelText(/Show 1 session/));
  assert.ok(await screen.findByLabelText(/^Open .* session/));
  assert.ok(!screen.queryByText("This session"));
});

test("a doc screen on a compact layout shows the doc alone", async () => {
  renderScreen({ data: reported(), params: docParams(), layout: COMPACT });
  await docShown();
  assert.ok(theDoc().getByText("All built"));
  assert.ok(!screen.queryByLabelText("More"));
});

test("a doc screen widened from compact gains the pane and keeps the draft in its doc", async () => {
  const params = docParams({ doc: "definition", edit: "1" });
  const { rerender } = renderScreen({ data: reported(), params, layout: COMPACT });
  await docShown();
  fireEvent.change(await theDoc().findByLabelText("Title"), { target: { value: "Playlist import v2" } });
  rerender(<TaskScreen {...props(params, WIDE)} />);
  assert.ok(await screen.findByLabelText("More"));
  assert.ok((theDoc().getByLabelText("Title") as unknown as { value: string }).value === "Playlist import v2");
});

test("a doc screen for a deleted task reads as deleted", async () => {
  renderScreen({ data: gone, params: docParams(), layout: WIDE });
  assert.ok(await screen.findByText("FEAT-234 was deleted"));
});

test("a question's reply form shows with Send in the dock", async () => {
  renderScreen({ data: detail({ stepId: "build", workspaceId: "wks_1", currentAgentId: "agt_1", ball: { ...needsReview, reason: "Agent asked a question", questions: [{ text: "Pick a database", recommended: null, options: [{ label: "SQLite", description: null }] }], replyTo: "message" } }) });
  const dock = await screen.findByTestId("dock");
  assert.ok(within(dock).getByLabelText("Send reply"));
  assert.ok(screen.getByLabelText("SQLite"), "the form itself is on the page");
  assert.ok((globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement !== screen.getByLabelText("SQLite"), "no keyboard pops up");
});

test("Archive stays on the screen and shows the archived task", async () => {
  let archivedAt: string | null = null;
  const { calls } = renderScreen({
    data: () => detail({ stepId: "build", archivedAt }),
    rpc: [on(taskArchiveRpc, () => ((archivedAt = "2026-10-02T10:00:00.000Z"), { task: taskView({ archivedAt }) }))],
  });
  await screen.findByText("Playlist import");
  fireEvent.click(screen.getByLabelText("More"));
  fireEvent.click(screen.getByLabelText("Archive"));
  assert.ok(await screen.findByRole("button", { name: "Unarchive" }));
  assert.ok(calls.some((c) => c.method === "task.archive"));
  assert.ok(screen.getByText("Playlist import"));
});

test("a task screen counts as a page, so the Tasks page under it stops polling", async () => {
  const under = {};
  const remove = boardView.addPage(under);
  try {
    const { unmount } = renderScreen();
    await screen.findByText("Playlist import");
    assert.ok(boardView.covered(under));
    unmount();
    assert.ok(!boardView.covered(under));
  } finally {
    remove();
  }
});

const gone = () => {
  throw new Error("Task not found: tsk_1");
};

test("why Create and start didn't start shows on the page, from the screen's params", async () => {
  renderScreen({ params: { taskId: "tsk_1", key: "FEAT-234", startError: "provider offline" } });
  assert.ok(await screen.findByText(/Task created, but .* didn't start: provider offline/));
});

test("a task that no longer exists reads as deleted, with no Try again", async () => {
  renderWithClient(<TaskScreen {...props()} />, { rpc: [on(taskGetRpc, gone)] });
  assert.ok(await screen.findByText("FEAT-234 was deleted"));
  assert.ok(!screen.queryByLabelText("Try again"));
});

test("with no key either, it says this task", async () => {
  renderWithClient(<TaskScreen {...props({ taskId: "tsk_1" })} />, { rpc: [on(taskGetRpc, gone)] });
  assert.ok(await screen.findByText("This task was deleted"));
});

test("a screen opened with no task at all reads as deleted, and asks for nothing", async () => {
  const { calls } = renderWithClient(<TaskScreen {...props({ key: "FEAT-234" })} />);
  assert.ok(await screen.findByText("FEAT-234 was deleted"));
  assert.ok(!calls.some((c) => c.method === "task.get"));
});

test("a task deleted elsewhere while its screen is open reads as deleted too", async () => {
  let deleted = false;
  const { client } = renderWithClient(<TaskScreen {...props()} />, { rpc: [on(taskGetRpc, () => (deleted ? gone() : detail()))] });
  await screen.findByText("Playlist import");
  deleted = true;
  await act(() => client.refetchQueries({ queryKey: ["multitrack", "task", "tsk_1"] }));
  assert.ok(await screen.findByText("FEAT-234 was deleted"));
  assert.ok(!screen.queryByText("Playlist import"));
  const query = client.getQueryCache().find({ queryKey: ["multitrack", "task", "tsk_1"] })!;
  assert.deepEqual(query.observers.map((o) => (o.options.refetchInterval as (q: typeof query) => number | false)(query)), [false], "it stops polling");
});

test("it reads as deleted from the first failure, while the query still retries", async () => {
  let deleted = false;
  const { client, rerender } = renderWithClient(<TaskScreen {...props()} />, { rpc: [on(taskGetRpc, () => (deleted ? gone() : detail()))] });
  await screen.findByText("Playlist import");
  client.setQueryDefaults(["multitrack", "task", "tsk_1"], { retry: 3, retryDelay: 60_000 });
  rerender(<TaskScreen {...props()} />);
  deleted = true;
  void client.refetchQueries({ queryKey: ["multitrack", "task", "tsk_1"] });
  assert.ok(await screen.findByText("FEAT-234 was deleted"));
  assert.equal(client.getQueryState(["multitrack", "task", "tsk_1"])?.status, "success", "still retrying");
  client.cancelQueries();
});

test("any other load error still offers Try again", async () => {
  renderWithClient(<TaskScreen {...props()} />, {
    rpc: [
      on(taskGetRpc, () => {
        throw new Error("daemon unreachable");
      }),
    ],
  });
  assert.ok(await screen.findByLabelText("Try again"));
  assert.ok(!screen.queryByText("FEAT-234 was deleted"));
});

test("Delete task opens the Tasks page, and the screen left behind reads as deleted", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  let deleted = false;
  renderWithClient(<TaskScreen {...props()} />, {
    rpc: [on(taskGetRpc, () => (deleted ? gone() : detail())), on(taskDeleteRpc, () => ((deleted = true), { ok: true as const }))],
  });
  await screen.findByText("Playlist import");
  fireEvent.click(screen.getByLabelText("More"));
  fireEvent.click(screen.getByLabelText("Delete task…"));
  fireEvent.click(await screen.findByLabelText("Delete task"));
  assert.ok(await screen.findByText("FEAT-234 was deleted"));
  assert.deepEqual(fake.surfaces, ["board"]);
});

test("a linked task opens another task screen on top, its key from a cached board list, a Done fetch included", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  const origin = taskView({ id: "tsk_0", key: "FEAT-100", title: "The origin", stepId: "done" });
  const { client } = renderScreen({ data: detail({ stepId: "build", origin: { agentId: null, taskId: "tsk_0", taskKey: "FEAT-100", title: "The origin" } }) });
  await screen.findByText("Playlist import");
  // A Tasks page open underneath fetched it with Show done on.
  client.setQueryData(["multitrack", "board", "settled", "done"], { tasks: [card(origin)] });
  fireEvent.click(screen.getByText("Follow-up of FEAT-100"));
  assert.deepEqual(fake.screens, [{ screenId: "task", params: { taskId: "tsk_0", key: "FEAT-100" } }]);
});

test("New follow-up opens the Tasks page with the draft", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  t.after(() => {
    const draft = newTaskDraft.current();
    if (draft) newTaskDraft.end(draft.id);
  });
  renderScreen({ data: detail({ stepId: "build" }) });
  await screen.findByText("Playlist import");
  fireEvent.click(screen.getByLabelText("More"));
  fireEvent.click(screen.getByLabelText("New follow-up…"));
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  assert.deepEqual(fake.surfaces, ["board"]);
  assert.equal(newTaskDraft.current()?.originTaskId, "tsk_1");
});

test("a task screen stays a full-width page if the window widens: its dock and an open form's text are kept", async () => {
  const { rerender } = renderScreen({ data: detail({ stepId: "test", workspaceId: "wks_1", ball: needsReview }) });
  fireEvent.click(await within(await screen.findByTestId("dock")).findByLabelText("Request changes…"));
  fireEvent.change(await screen.findByLabelText("Requested changes"), { target: { value: "Not yet" } });
  rerender(<TaskScreen {...props(undefined, { compact: false, platform: "web" } as PluginScreenProps["layout"])} />);
  assert.ok(screen.getByTestId("dock"));
  assert.ok((screen.getByLabelText("Requested changes") as unknown as { value: string }).value === "Not yet");
  assert.ok(!screen.queryByLabelText("Close"));
});

test("a press outside More closes it, and so does Escape", async () => {
  const navigation: PluginScreenProps["navigation"] = { openAgent: () => {}, openWorkspace: () => {} };
  renderWithClient(<TaskScreen {...props()} navigation={navigation} />, { rpc: [on(taskGetRpc, () => detail())] });
  await screen.findByText("Playlist import");
  fireEvent.click(screen.getByLabelText("More"));
  assert.ok(screen.getByLabelText("Archive"));
  fireEvent.click(screen.getByLabelText("Close menu"));
  await waitFor(() => assert.ok(!screen.queryByLabelText("Archive")));
  fireEvent.click(screen.getByLabelText("More"));
  assert.ok(screen.getByLabelText("Archive"));
  dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await waitFor(() => assert.ok(!screen.queryByLabelText("Archive")));
});

// The project's TypeScript has no DOM lib.
const dom = globalThis as unknown as { document: EventTarget; KeyboardEvent: new (type: string, init: object) => Event };

// A script step's run (FEAT-390): Show more opens its whole saved output on the full page.
const ci = on(tracksListRpc, () => ({ tracks: [...BUILTIN_TRACKS, { id: "ci", name: "CI", description: "", workspace: "main" as const, template: "ci", steps: [BACKLOG, { id: "tests", name: "Tests", agent: false, script: { command: "npm test" } }, DONE] }], errors: [], templates: [] }));
const tail = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n");
const scriptRun = (over: Partial<NonNullable<TaskView["deploy"]>> = {}): NonNullable<TaskView["deploy"]> => ({ id: "dpl_1", kind: "script", state: "failed", command: "npm test", startedAt: "2026-10-01T10:00:00.000Z", finishedAt: "2026-10-01T10:01:00.000Z", exitCode: 1, reason: "Tests failed (exit 1)", outputTail: tail, ...over });
const inTests = (run: NonNullable<TaskView["deploy"]>) => detail({ trackId: "ci", stepId: "tests", deploy: run, ball: { ...needsReview, reason: run.reason ?? "Tests running: npm test" } });

test("Show more opens the full page at the run's Output, with the verdict above the whole saved tail", async (t) => {
  const fake = fakeClientContext();
  t.after(setHost(fake.client));
  renderScreen({ data: inTests(scriptRun()), params: docParams({ doc: "definition" }), layout: WIDE, rpc: [ci] });
  fireEvent.click(await screen.findByLabelText("Show the whole saved output"));
  assert.ok(await theDoc().findByText("line 1"));
  assert.ok(theDoc().getByText("line 200"));
  assert.ok(theDoc().getByText("npm test"), "the verdict's command");
  assert.ok(theDoc().getByText(/failed \(exit 1\)/));
  assert.ok(screen.getByRole("tab", { name: "Output" }));
});

test("while the run is going, the full page's Output keeps reading the newest output", async () => {
  let printed = "ok 1";
  const { client } = renderScreen({ data: inTests(scriptRun({ state: "running", finishedAt: null, exitCode: null, reason: null, outputTail: null })), params: docParams({ doc: "output" }), layout: WIDE, rpc: [ci, on(scriptOutputRpc, () => ({ output: printed }))] });
  await docShown();
  assert.ok(await theDoc().findByText("ok 1"));
  assert.ok(theDoc().getByText("npm test"), "Running, with its command");
  const query = client.getQueryCache().find({ queryKey: ["multitrack", "script-output", "tsk_1"] })!;
  assert.ok(query.observers.every((o) => o.options.refetchInterval === 2000), "polled every 2 s while it runs");
  printed = "ok 1\nok 2";
  await act(() => client.refetchQueries({ queryKey: ["multitrack", "script-output", "tsk_1"] }));
  assert.ok(await theDoc().findByText("ok 2"));
});

test("a task on a track that merges on its own says so next to the track's name, explained on hover", async () => {
  const deps = on(tracksListRpc, () => ({ tracks: [...BUILTIN_TRACKS, { ...BUILTIN_TRACKS.find((t) => t.id === "quick")!, id: "deps", name: "Deps", merges: true }], errors: [], templates: [] }));
  renderScreen({ data: detail({ trackId: "deps", stepId: "build" }), rpc: [deps] });
  const label = (await screen.findByText("Merges on its own")) as unknown as { getAttribute(n: string): string | null };
  assert.match(label.getAttribute("title") ?? "", /with nobody looking/);
});

test("a task on a track that doesn't merge on its own has no such label", async () => {
  renderScreen();
  assert.ok(await screen.findByText("Playlist import"));
  assert.ok(!screen.queryByText("Merges on its own"));
});
