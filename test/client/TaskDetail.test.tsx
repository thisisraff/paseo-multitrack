import { test } from "node:test";
import assert from "node:assert/strict";
import { newTaskDraft } from "../../client/new-task-draft.ts";
import { TaskDetail } from "../../client/TaskDetail.tsx";
import { attachmentListRpc, draftDiscardRpc, suggestionDismissRpc, suggestionFileRpc, suggestionReopenRpc, taskArchiveRpc, taskDeleteRpc, taskGetRpc, taskMoveRpc, taskRespondPermissionRpc, taskUnarchiveRpc, tracksListRpc, type AttachmentView, type TaskView } from "../../shared/rpc.ts";
import type { SuggestionView } from "../../shared/suggestions.ts";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";
import { THEME, doneTask, taskView } from "./fixtures.ts";
import { TEMPLATES, act, assertPinnedTopRow, fireEvent, on, renderWithClient, screen, waitFor, within } from "./render.tsx";
import { resetToasts, toasts } from "./fake-plugin/react-native.tsx";

const CAPS = { compact: false, web: true, canOpenFiles: false, canPickFiles: false, canPlayVideo: false } as Parameters<typeof TaskDetail>[0]["caps"];
const task = taskView({ id: "tsk_1", title: "Playlist import", stepId: "build" });

/** Opens the pane's More and picks `item`. */
async function more(item: string) {
  fireEvent.click(await screen.findByLabelText("More"));
  fireEvent.click(screen.getByLabelText(item));
}

function pane() {
  let closed = 0;
  const result = renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} onClose={() => closed++} />, {
    rpc: [on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })), on(taskDeleteRpc, () => ({ ok: true as const }))],
  });
  return { ...result, closed: () => closed };
}

test("the pane's top row stays pinned above the page's scroll, and More opens outside the scroll", async () => {
  pane();
  assertPinnedTopRow(await screen.findByLabelText("More"), "Playlist import");
});

test("the pane is the Task panel's page: Your move, then the details, with Close and More in its top bar", async () => {
  pane();
  assert.ok(await screen.findByTestId("your-move"));
  assert.ok(screen.getByTestId("flow-strip"));
  for (const label of ["Column", "New follow-up", "Archive", "Delete task", "Open session", "Session options"]) assert.ok(!screen.queryByLabelText(label), `${label} moved into More or the session rows`);
  assert.ok(!screen.queryByText(/Needs you \d/), "the board lists what needs you already");
});

test("More's Delete task… confirms in place, saying the sessions and workspace stay in Paseo; Cancel is the never-mind", async () => {
  const { calls, closed } = pane();
  await screen.findByLabelText("More");
  assert.ok(!screen.queryByText("Sessions and workspace stay in Paseo."), "no hint before it's asked");
  await more("Delete task…");
  assert.ok(screen.getByText("Delete FEAT-1?"));
  assert.ok(screen.getByText("Sessions and workspace stay in Paseo."));
  assert.ok(!screen.queryByLabelText("Keep"));
  fireEvent.click(screen.getByLabelText("Cancel"));
  assert.ok(!screen.queryByText("Delete FEAT-1?"), "Cancel restores the menu");
  fireEvent.click(screen.getByLabelText("Delete task…"));
  assert.ok(!calls.some((c) => c.method === "task.delete"));
  fireEvent.click(screen.getByLabelText("Delete task"));
  await waitFor(() => assert.equal(closed(), 1));
});

test("the pane's ✕ closes it", async () => {
  const { closed } = pane();
  await screen.findByText("Playlist import");
  fireEvent.click(screen.getByLabelText("Close"));
  assert.equal(closed(), 1);
});

test("while the task loads, the pane is a skeleton, and Close still closes", async () => {
  let closed = 0;
  renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} onClose={() => closed++} />, { rpc: [on(taskGetRpc, () => new Promise<never>(() => {}))] });
  assert.ok(await screen.findByLabelText("Loading the task"));
  fireEvent.click(screen.getByLabelText("Close"));
  assert.equal(closed, 1);
});

test("the pane's breadcrumb, with the key, sits above the title", async () => {
  pane();
  const title = await screen.findByText("Playlist import");
  const key = screen.getByLabelText(`Copy ${task.key}`) as unknown as { compareDocumentPosition(other: unknown): number };
  assert.ok(key.compareDocumentPosition(title) & 4, "the title follows the key");
});

test("More's Move to step moves the task by pick, then Move to <step>", async () => {
  const { calls } = renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })), on(taskMoveRpc, () => ({ task }))],
  });
  await more("Move to step…");
  fireEvent.click(screen.getByLabelText("Review"));
  assert.ok(!calls.some((c) => c.method === "task.move"));
  fireEvent.click(screen.getByLabelText("Move to Review"));
  await waitFor(() => assert.deepEqual(calls.find((c) => c.method === "task.move")?.input, { id: "tsk_1", stepId: "review", stopRunning: true, runAutomation: true, doneActions: true }));
});

const archived = taskView({ id: "tsk_1", title: "Playlist import", stepId: "build", archivedAt: "2026-10-02T10:00:00.000Z" });

test("More's Archive is one click, and a refusal shows under it", async () => {
  const { calls } = renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [
      on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
      on(taskArchiveRpc, () => {
        throw new Error("FEAT-1 has a session working. Wait for it to finish, then archive it.");
      }),
    ],
  });
  await more("Archive");
  await screen.findByText("FEAT-1 has a session working. Wait for it to finish, then archive it.");
  assert.deepEqual(calls.find((c) => c.method === "task.archive")?.input, { id: "tsk_1" });
});

test("an archived task offers only Unarchive, and its More holds only Delete task…", async () => {
  const { calls } = renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [on(taskGetRpc, () => ({ task: archived, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })), on(taskUnarchiveRpc, () => ({ task }))],
  });
  await screen.findByText("Archived: off the board, and nothing runs until you unarchive it.");
  fireEvent.click(screen.getByLabelText("More"));
  assert.ok(!screen.queryByLabelText("Archive"));
  assert.ok(!screen.queryByLabelText("Move to step…"));
  assert.ok(screen.getByLabelText("Delete task…"));
  fireEvent.click(screen.getByLabelText("Unarchive"));
  await waitFor(() => assert.deepEqual(calls.find((c) => c.method === "task.unarchive")?.input, { id: "tsk_1" }));
});

test("a Create and start that didn't start says so", async () => {
  const quick = taskView({ id: "tsk_1", title: "Fix login", trackId: "quick", stepId: "build" });
  renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} startError="provider offline" />, {
    rpc: [on(taskGetRpc, () => ({ task: quick, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }))],
  });
  assert.ok(await screen.findByText("Task created, but Build didn't start: provider offline"));
});

test("a follow-up's header says Follow-up of its origin task, which opens it", async () => {
  const followUp = taskView({ id: "tsk_1", title: "Rate-limit retries", origin: { agentId: null, taskId: "tsk_0", taskKey: "FEAT-12", title: "Playlist import" } });
  const opened: string[] = [];
  renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} onOpenTask={(id) => opened.push(id)} />, {
    rpc: [on(taskGetRpc, () => ({ task: followUp, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }))],
  });
  fireEvent.click(await screen.findByLabelText("Follow-up of FEAT-12"));
  assert.deepEqual(opened, ["tsk_0"]);
});

test("a task filed from a plain session still says which session, and a deleted origin isn't linked", async () => {
  const fromSession = taskView({ id: "tsk_1", title: "Tidy logs", origin: { agentId: "s1", taskId: null, taskKey: null, title: "Debug imports" } });
  renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} onOpenTask={() => {}} />, {
    rpc: [on(taskGetRpc, () => ({ task: fromSession, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }))],
  });
  assert.ok(await screen.findByText(/from “Debug imports”/));
});

const suggestion = (id: number, title: string, overrides: Partial<SuggestionView> = {}): SuggestionView => ({
  id, agentId: "a1", reportedAt: "2026-10-02T10:00:00.000Z", title, description: `${title}: why it matters.`, trackId: null,
  state: "open", filedTaskId: null, filedTaskKey: null, filedOpenable: false, ...overrides,
});

function withSuggestions(suggestions: SuggestionView[], rpc: NonNullable<Parameters<typeof renderWithClient>[1]>["rpc"] = []) {
  return renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions })), ...rpc],
  });
}

test("open suggested follow-ups are listed as cards, without File or Dismiss of their own; the rest fold", async () => {
  withSuggestions([
    suggestion(1, "Retry imports", { trackId: "quick" }),
    suggestion(2, "Tidy logs", { state: "dismissed" }),
    suggestion(3, "Rename the step", { state: "filed", filedTaskId: "tsk_20", filedTaskKey: "FEAT-20", filedOpenable: true }),
  ]);
  assert.ok(await screen.findByText("Retry imports"));
  assert.ok(screen.getByText("#1 · Quick fix · Retry imports: why it matters."));
  assert.ok(screen.getByLabelText("Read “Retry imports”"));
  assert.ok(!screen.queryByText("File"), "filed from the reader, once read");
  assert.ok(!screen.queryByLabelText("Dismiss “Retry imports”"));
  assert.ok(!screen.queryByText("Tidy logs"), "folded");
  fireEvent.click(screen.getByLabelText("2 filed or dismissed"));
  assert.ok(screen.getByText("#2 Tidy logs"));
  assert.ok(screen.getByText("Filed FEAT-20"));
});

test("without suggested follow-ups there's no list", async () => {
  withSuggestions([]);
  await screen.findByTestId("your-move");
  assert.ok(!screen.queryByText(/filed or dismissed/));
  assert.ok(!screen.queryByText("Suggested follow-ups"));
});

test("a filed suggestion's row opens its task", async () => {
  const opened: string[] = [];
  renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} onOpenTask={(id) => opened.push(id)} />, {
    rpc: [
      on(taskGetRpc, () => ({
        task, agents: [], events: [], attachments: [], snapshot: null, hooks: [],
        suggestions: [suggestion(8, "Tidy logs", { state: "filed", filedTaskId: "tsk_20", filedTaskKey: "FEAT-20", filedOpenable: true })],
      })),
    ],
  });
  fireEvent.click(await screen.findByLabelText("1 filed or dismissed"));
  fireEvent.click(screen.getByLabelText("Filed FEAT-20"));
  assert.deepEqual(opened, ["tsk_20"]);
});

test("a suggestion that can't be filed shows why in its reader", async () => {
  withSuggestions([suggestion(7, "Retry imports")], [on(suggestionFileRpc, () => { throw new Error("Unknown track: feature"); })]);
  fireEvent.click(await screen.findByLabelText("Read “Retry imports”"));
  const reader = within(await screen.findByRole("dialog"));
  fireEvent.click(reader.getByText("File in Backlog"));
  assert.ok(await reader.findByText("Unknown track: feature"));
});

test("a suggestion's row opens it to read in full, with the others a step away", async () => {
  withSuggestions([
    suggestion(1, "Retry imports", { trackId: "quick", description: "## Why\n\nImports fail **once** in ten." }),
    suggestion(2, "Tidy logs"),
  ]);
  // The row's preview is plain text, not the markdown's syntax.
  assert.ok(await screen.findByText("#1 · Quick fix · Why Imports fail once in ten."));
  fireEvent.click(screen.getByLabelText("Read “Retry imports”"));
  const reader = within(await screen.findByRole("dialog"));
  assert.ok(reader.getByText("Suggested follow-up #1 · 1 of 2"));
  assert.ok(reader.getByText("Files as a Quick fix task"));
  assert.ok(reader.getByText("Why"));
  assert.ok(reader.getByText("once"));
  fireEvent.click(reader.getByLabelText("Next suggestion"));
  assert.ok(reader.getByText("Tidy logs: why it matters."));
  // The X; the backdrop, also in the dialog, comes after the reader.
  fireEvent.click(reader.getAllByLabelText("Close")[0]!);
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
});

test("File in Backlog in the reader files it and moves on to the next open suggestion", async () => {
  const { calls } = withSuggestions([suggestion(7, "Retry imports"), suggestion(8, "Tidy logs")], [
    on(suggestionFileRpc, () => ({ task: taskView({ id: "tsk_21", key: "FEAT-21", title: "Retry imports" }) })),
  ]);
  fireEvent.click(await screen.findByLabelText("Read “Retry imports”"));
  const reader = within(await screen.findByRole("dialog"));
  fireEvent.click(reader.getByText("File in Backlog"));
  await waitFor(() => assert.deepEqual(calls.find((c) => c.method === "suggestion.file")?.input, { id: 7 }));
  assert.ok(await reader.findByText("Tidy logs: why it matters."));
});

test("the reader's File menu files and starts the task's first step, and closes after the last one", async () => {
  const { calls } = withSuggestions([suggestion(7, "Retry imports", { trackId: "quick" })], [
    on(suggestionFileRpc, () => ({ task: taskView({ id: "tsk_21", key: "QUICK-21", title: "Retry imports", trackId: "quick", stepId: "build" }) })),
  ]);
  fireEvent.click(await screen.findByLabelText("Read “Retry imports”"));
  const reader = within(await screen.findByRole("dialog"));
  assert.ok(!reader.queryByText("File and start Build"), "only in the menu");
  fireEvent.click(reader.getByLabelText("More ways to file"));
  fireEvent.click(screen.getByText("File and start Build"));
  await waitFor(() => assert.deepEqual(calls.find((c) => c.method === "suggestion.file")?.input, { id: 7, start: true }));
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
});

test("in the reader, Escape closes the open File menu first, then the reader", async () => {
  withSuggestions([suggestion(7, "Retry imports", { trackId: "quick" })]);
  fireEvent.click(await screen.findByLabelText("Read “Retry imports”"));
  const reader = within(await screen.findByRole("dialog", { name: "Retry imports" }));
  const caret = reader.getByLabelText("More ways to file");
  (caret as unknown as { focus(): void }).focus();
  fireEvent.click(caret);
  assert.ok(await screen.findByRole("menu"));
  const dom = globalThis as unknown as { document: { activeElement: unknown; dispatchEvent(e: unknown): void }; KeyboardEvent: new (type: string, init: object) => unknown };
  await waitFor(() => assert.ok(dom.document.activeElement === screen.getByRole("menuitem")));
  act(() => dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await waitFor(() => assert.ok(!screen.queryByRole("menu")));
  assert.ok(screen.getByRole("dialog", { name: "Retry imports" }), "the reader stays");
  assert.ok(dom.document.activeElement === screen.getByLabelText("More ways to file"));
  act(() => dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
});

test("a File and start that filed but didn't start stays open and says why", async () => {
  let filed = false;
  renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [
      on(taskGetRpc, () => ({
        task, agents: [], events: [], attachments: [], snapshot: null, hooks: [],
        suggestions: [suggestion(7, "Retry imports", filed ? { state: "filed", filedTaskId: "tsk_21", filedTaskKey: "FEAT-21", filedOpenable: true } : {})],
      })),
      on(suggestionFileRpc, () => {
        filed = true;
        return { task: taskView({ id: "tsk_21", key: "FEAT-21", title: "Retry imports" }), startError: "provider offline" };
      }),
    ],
  });
  fireEvent.click(await screen.findByLabelText("Read “Retry imports”"));
  const reader = within(await screen.findByRole("dialog"));
  fireEvent.click(reader.getByLabelText("More ways to file"));
  fireEvent.click(screen.getByText("File and start Define"));
  assert.ok(await reader.findByText("Filed FEAT-21, but Define didn't start: provider offline"));
  await waitFor(() => assert.ok(!reader.queryByText("File in Backlog"), "a filed one can't be filed again"));
});

test("a File and start that fails after the reader was closed says why in a toast", async () => {
  resetToasts();
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  withSuggestions([suggestion(7, "Retry imports")], [
    on(suggestionFileRpc, async () => {
      await answered;
      return { task: taskView({ id: "tsk_21", key: "FEAT-21", title: "Retry imports" }), startError: "provider offline" };
    }),
  ]);
  fireEvent.click(await screen.findByLabelText("Read “Retry imports”"));
  const reader = within(await screen.findByRole("dialog"));
  fireEvent.click(reader.getByLabelText("More ways to file"));
  fireEvent.click(screen.getByText("File and start Define"));
  // The X; the backdrop, also in the dialog, comes after the reader.
  fireEvent.click(reader.getAllByLabelText("Close")[0]!);
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
  answer();
  await waitFor(() => assert.deepEqual(toasts, ["Filed FEAT-21, but Define didn't start: provider offline"]));
});

test("Dismiss in the reader dismisses it, and a dismissed one opens read-only", async () => {
  const { calls } = withSuggestions([suggestion(7, "Retry imports"), suggestion(8, "Tidy logs", { state: "dismissed" })], [on(suggestionDismissRpc, () => ({ ok: true as const }))]);
  fireEvent.click(await screen.findByLabelText("Read “Retry imports”"));
  fireEvent.click(within(await screen.findByRole("dialog")).getByText("Dismiss"));
  await waitFor(() => assert.deepEqual(calls.find((c) => c.method === "suggestion.dismiss")?.input, { id: 7 }));
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
  fireEvent.click(screen.getByLabelText("1 filed or dismissed"));
  fireEvent.click(screen.getByLabelText("Read “Tidy logs”"));
  const reader = within(await screen.findByRole("dialog"));
  assert.ok(reader.getByText("Dismissed"));
  assert.ok(!reader.queryByText("File in Backlog"));
});

test("Reopen in a dismissed suggestion's reader makes it open again, there to file", async () => {
  let state: SuggestionView["state"] = "dismissed";
  const { calls } = renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [
      on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [suggestion(7, "Retry imports", { state })] })),
      on(suggestionReopenRpc, () => {
        state = "open";
        return { ok: true as const };
      }),
    ],
  });
  fireEvent.click(await screen.findByLabelText("1 filed or dismissed"));
  fireEvent.click(screen.getByLabelText("Read “Retry imports”"));
  const reader = within(await screen.findByRole("dialog"));
  fireEvent.click(reader.getByText("Reopen"));
  await waitFor(() => assert.deepEqual(calls.find((c) => c.method === "suggestion.reopen")?.input, { id: 7 }));
  assert.ok(await reader.findByText("File in Backlog"), "the reader stays on it");
  assert.ok(!reader.queryByText("Reopen"));
});

test("a filed suggestion's reader offers no Reopen", async () => {
  withSuggestions([suggestion(7, "Retry imports", { state: "filed", filedTaskId: "tsk_20", filedTaskKey: "FEAT-20", filedOpenable: true })]);
  fireEvent.click(await screen.findByLabelText("1 filed or dismissed"));
  fireEvent.click(screen.getByLabelText("Read “Retry imports”"));
  const reader = within(await screen.findByRole("dialog"));
  assert.ok(reader.getByText("Filed FEAT-20"));
  assert.ok(!reader.queryByText("Reopen"));
});

test("the browser's back button closes the reader and leaves the task open", async () => {
  withSuggestions([suggestion(7, "Retry imports")]);
  fireEvent.click(await screen.findByLabelText("Read “Retry imports”"));
  await screen.findByRole("dialog");
  (globalThis as unknown as { history: { back(): void } }).history.back();
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
  assert.ok(screen.getByLabelText("Read “Retry imports”"));
});

const original = taskView({ id: "tsk_1", key: "BUG-12", title: "Playlist import", trackId: "bugfix", stepId: "review", projectPath: "/repo" });

function followUpPane(draftFiles: AttachmentView[] = []) {
  const ended = newTaskDraft.current();
  if (ended) newTaskDraft.end(ended.id);
  return renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [
      on(taskGetRpc, () => ({ task: original, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
      on(draftDiscardRpc, () => ({ ok: true as const })),
      on(attachmentListRpc, () => ({ attachments: draftFiles })),
    ],
  });
}

test("New follow-up opens New task on this task's project and track, linked back to it", async () => {
  followUpPane();
  newTaskDraft.open({ trackId: "quick", projectPath: "/other" });
  newTaskDraft.hide();
  await more("New follow-up…");
  await waitFor(() => assert.ok(newTaskDraft.current()?.originTaskId === "tsk_1"));
  const draft = newTaskDraft.current();
  assert.ok(draft);
  assert.deepEqual([draft.title, draft.description, draft.trackId, draft.projectPath, draft.originTaskId, draft.open], ["", "Follow-up of BUG-12", "bugfix", "/repo", "tsk_1", true]);
});

test("a follow-up of a task on a track that merges on its own goes to the default track", async () => {
  const ended = newTaskDraft.current();
  if (ended) newTaskDraft.end(ended.id);
  const merging = { ...BUILTIN_TRACKS.find((t) => t.id === "quick")!, id: "dependabot", name: "Dependabot", merges: true, template: "quick" };
  renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [
      on(taskGetRpc, () => ({ task: { ...original, key: "DEP-3", trackId: "dependabot" }, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
      on(tracksListRpc, () => ({ tracks: [...BUILTIN_TRACKS.map((t) => ({ ...t, template: t.id })), merging], errors: [], templates: TEMPLATES })),
      on(draftDiscardRpc, () => ({ ok: true as const })),
      on(attachmentListRpc, () => ({ attachments: [] })),
    ],
  });
  await more("New follow-up…");
  await waitFor(() => assert.ok(newTaskDraft.current()?.originTaskId === "tsk_1"));
  assert.equal(newTaskDraft.current()?.trackId, "feature");
});

test("New follow-up asks before replacing a draft you wrote in, and discards its files", async () => {
  const { calls } = followUpPane();
  const mine = newTaskDraft.open({ trackId: "quick", projectPath: "/other" });
  newTaskDraft.update({ title: "Half-written" });
  newTaskDraft.hide();
  await more("New follow-up…");
  assert.equal(newTaskDraft.current()?.id, mine.id, "not replaced yet");
  assert.ok(screen.getByText("Replace your draft?"), "asks in place");
  fireEvent.click(screen.getByLabelText("Replace draft"));
  assert.equal(newTaskDraft.current()?.originTaskId, "tsk_1");
  await waitFor(() => assert.deepEqual(calls.find((c) => c.method === "draft.discard")?.input, { draftId: mine.id }));
});

test("New follow-up asks before replacing a draft that only has files", async () => {
  followUpPane([{ name: "trace.log", size: 10, mime: "text/plain", createdAt: "2026-10-28T00:00:00.000Z" }]);
  const mine = newTaskDraft.open({ trackId: "quick", projectPath: "/other" });
  newTaskDraft.hide();
  await more("New follow-up…");
  assert.ok(await screen.findByLabelText("Replace your draft?"));
  assert.ok(newTaskDraft.current()?.id === mine.id, "not replaced yet");
});

test("New follow-up replaces an unedited follow-up draft without asking", async () => {
  followUpPane();
  newTaskDraft.seed({ title: "", description: "Follow-up of FEAT-1", trackId: "quick", projectPath: "/other", originTaskId: "tsk_9" });
  newTaskDraft.hide();
  await more("New follow-up…");
  await waitFor(() => assert.ok(newTaskDraft.current()?.originTaskId === "tsk_1"));
  assert.ok(!screen.queryByLabelText("Replace your draft?"));
});

test("a task whose wrap-up failed shows a failed status", async () => {
  const failed = doneTask({ state: "failed", name: "Retro" }, { id: "tsk_1" });
  renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} onClose={() => {}} />, {
    rpc: [on(taskGetRpc, () => ({ task: failed, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] }))],
  });
  assert.ok(await screen.findByText("Retro failed"));
  assert.ok(screen.getByTestId("icon-CircleX"));
});

const PLAN = Array.from({ length: 12 }, (_, i) => `${i + 1}. Step ${i + 1}`).join("\n");

function waitingOn(request: NonNullable<TaskView["ball"]["request"]>, respond?: () => { task: TaskView }) {
  const waitingTask = taskView({
    id: "tsk_1",
    title: "Playlist import",
    stepId: "build",
    ball: { state: "needs_me", reason: request.kind === "plan" ? "Agent wants plan approval" : "Agent needs permission", since: null, message: request.kind === "plan" ? PLAN : null, questions: [], replyTo: null, request },
  });
  return renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [on(taskGetRpc, () => ({ task: waitingTask, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })), on(taskRespondPermissionRpc, respond ?? (() => ({ task: waitingTask })))],
  });
}
const plan = { requestId: "req_1", kind: "plan" as const, tool: "ExitPlanMode", summary: null, actions: [] };
const bash = { requestId: "req_1", kind: "permission" as const, tool: "Bash", summary: "rm -rf *.tmp `x`", actions: [] };
const responses = (calls: { method: string; input: unknown }[]) => calls.filter((c) => c.method === "task.respond-permission").map((c) => c.input);

// The Status folds the plan to 8 lines by measuring it, which happy-dom can't: only its text is checked here.
test("Your move shows the plan, then Approve plan and Keep planning", async () => {
  resetToasts();
  const { calls } = waitingOn(plan);
  assert.ok(await screen.findByText(/Step 12/));
  assert.ok(screen.getByLabelText("Keep planning…"));
  fireEvent.click(screen.getByLabelText("Approve plan"));
  await waitFor(() => assert.deepEqual(toasts, ["Plan approved"]));
  assert.deepEqual(responses(calls), [{ id: "tsk_1", requestId: "req_1", choice: "allow" }]);
});

test("Keep planning… opens the Request changes form, which sends what to change", async () => {
  resetToasts();
  const { calls } = waitingOn(plan);
  fireEvent.click(await screen.findByLabelText("Keep planning…"));
  assert.ok(!screen.queryByLabelText("Approve plan"), "Send is the one filled button while the form is open");
  fireEvent.change(screen.getByLabelText("Requested changes"), { target: { value: "Split the migration out" } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  fireEvent.click(screen.getByLabelText("Keep planning"));
  await waitFor(() => assert.deepEqual(toasts, ["Sent back to planning"]));
  assert.deepEqual(responses(calls), [{ id: "tsk_1", requestId: "req_1", choice: "deny", note: "Split the migration out" }]);
});

test("a permission's Your move card shows the tool and summary as typed, with Allow and Deny", async () => {
  const { calls } = waitingOn(bash);
  assert.ok(await screen.findByText("Bash"));
  assert.ok(screen.getByText("rm -rf *.tmp `x`"));
  assert.ok(!screen.queryByLabelText("Keep planning…"));
  fireEvent.click(screen.getByLabelText("Deny"));
  await waitFor(() => assert.deepEqual(responses(calls), [{ id: "tsk_1", requestId: "req_1", choice: "deny" }]));
});

test("a stale answer shows why in the card", async () => {
  waitingOn(bash, () => {
    throw new Error("This request was already answered or withdrawn.");
  });
  fireEvent.click(await screen.findByLabelText("Allow"));
  assert.ok(await screen.findByText("This request was already answered or withdrawn."));
});

test("a plan with the provider's own choices fills its primary, and Keep planning sends the note with its refusing one", async () => {
  resetToasts();
  const actions = [
    { id: "implement", label: "Implement", behavior: "allow" as const, variant: "primary" as const },
    { id: "dismiss", label: "Not yet", behavior: "deny" as const, variant: "danger" as const },
  ];
  const { calls } = waitingOn({ ...plan, actions });
  assert.ok(await screen.findByLabelText("Implement"));
  assert.ok(!screen.queryByLabelText("Approve plan"));
  fireEvent.click(screen.getByLabelText("Keep planning…"));
  fireEvent.change(screen.getByLabelText("Requested changes"), { target: { value: "Fewer steps" } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  fireEvent.click(screen.getByLabelText("Keep planning"));
  await waitFor(() => assert.deepEqual(toasts, ["Sent back to planning"]));
  assert.deepEqual(responses(calls), [{ id: "tsk_1", requestId: "req_1", choice: { actionId: "dismiss" }, note: "Fewer steps" }]);
});

test("a held wrap-up's buttons are in the pane's Your move, not in the hook row", async () => {
  const held = doneTask({ state: "held", detail: "3 uncommitted files" }, { id: "tsk_1" });
  const hooks = [{ name: "Archive the workspace", kind: "builtin" as const, state: "held" as const, detail: "3 uncommitted files", agentId: null, current: true, earlier: [] }];
  renderWithClient(<TaskDetail taskId="tsk_1" theme={THEME} caps={CAPS} />, {
    rpc: [on(taskGetRpc, () => ({ task: held, agents: [], events: [], attachments: [], snapshot: null, hooks, suggestions: [] }))],
  });
  assert.ok(await screen.findByLabelText("Skip this action"));
  const move = within(screen.getByTestId("your-move"));
  assert.ok(move.getByLabelText("Skip this action"));
  assert.ok(move.getByLabelText("Clean up anyway…"));
});
