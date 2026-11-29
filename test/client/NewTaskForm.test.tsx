import { test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { NewTaskForm } from "../../client/NewTaskForm.tsx";
import { newTaskDraft, type NewTaskDraft } from "../../client/new-task-draft.ts";
import { attachmentListRpc, projectsListRpc, taskCreateRpc, tracksListRpc } from "../../shared/rpc.ts";
import { BACKLOG, DONE } from "../../shared/tracks.ts";
import { THEME, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";
import { resetToasts, toasts } from "./fake-plugin/react-native.tsx";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";

const CAPS = { compact: false, web: true, canOpenFiles: false, canPickFiles: false, canPasteDrop: false, canPlayVideo: false } as Parameters<typeof NewTaskForm>[0]["caps"];
const SCRIPT_FIRST = { id: "scripted", name: "Script first", description: "", workspace: "main" as const, steps: [BACKLOG, { id: "lint", name: "Lint", agent: false, script: { command: "npm run lint" } }, DONE] };
const DECIDE_FIRST = { id: "decide", name: "Decide first", description: "", workspace: "main" as const, steps: [BACKLOG, { id: "decide", name: "Decide", agent: false }, DONE] };
/** A track that merges on its own: its tasks come only from PRs it adopts. */
const DEPS = { id: "deps", name: "Deps", description: "", workspace: "worktree" as const, merges: true, steps: [BACKLOG, { id: "judge", name: "Judge", agent: true }, DONE] };

function form({ trackId = "quick", startError = null as string | null, startNote = null as string | null, projectPath = "/repo" as string | null, projects = [{ name: "repo", path: "/repo" }], stepModels = undefined as NewTaskDraft["stepModels"] } = {}) {
  newTaskDraft.setStartNow(false);
  const created: { taskId: string; result: { startError: string | null } }[] = [];
  function Form() {
    const [draft, setDraft] = useState<NewTaskDraft>({ id: "drf_test1234", title: "Fix login", description: "", append: "", trackId, projectPath, originTaskId: null, expanded: false, open: true, ...(stepModels ? { stepModels } : {}) });
    return (
      <NewTaskForm
        theme={THEME}
        caps={CAPS}
        draft={draft}
        onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
        onCreated={(taskId, result) => created.push({ taskId, result })}
        onCancel={() => {}}
      />
    );
  }
  const result = renderWithClient(
    <Form />,
    {
      rpc: [
        on(tracksListRpc, () => ({ tracks: [...BUILTIN_TRACKS, DECIDE_FIRST, SCRIPT_FIRST, DEPS].map((t) => ({ ...t, template: t.id })), errors: [], templates: [] })),
        on(projectsListRpc, () => ({ projects })),
        on(attachmentListRpc, () => ({ attachments: [] })),
        on(taskCreateRpc, () => ({ task: taskView({ id: "tsk_9" }), started: startError || startNote ? null : { agentId: "agt_1", workspaceId: "ws_1" }, startError, startNote })),
      ],
    },
  );
  return { ...result, created };
}

test("the start checkbox is named after the track's first step", async () => {
  form({ trackId: "feature" });
  assert.ok(await screen.findByRole("checkbox", { name: "Start Define now" }));
  form({ trackId: "quick" });
  assert.ok(await screen.findByRole("checkbox", { name: /Start Build now/ }));
});

test("a script first step's checkbox says it runs its command, with no prompt to add to", async () => {
  form({ trackId: "scripted" });
  fireEvent.click(await screen.findByRole("checkbox", { name: "Run Lint's command now" }));
  assert.ok(!screen.queryByLabelText("Prompt addition"));
});

test("the description's placeholder names no step", async () => {
  form({ trackId: "feature" });
  assert.ok(await screen.findByPlaceholderText("A short description is fine. The first step will flesh it out."));
});

test("there's no start checkbox when the track's first step has no agent", async () => {
  form({ trackId: "decide" });
  await screen.findByText("Decide first");
  assert.ok(!screen.queryByRole("checkbox"));
});

test("unticked, Create task sends no start", async () => {
  const { calls } = form();
  fireEvent.click(await screen.findByLabelText("Create task"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.create")));
  const input = calls.find((c) => c.method === "task.create")!.input as Record<string, unknown>;
  assert.equal(input.start, undefined);
  assert.equal(input.append, undefined);
});

test("ticked, the button reads Create and start and sends the start with the prompt addition", async () => {
  const { calls, created } = form();
  fireEvent.click(await screen.findByRole("checkbox", { name: /Start Build now/ }));
  fireEvent.change(await screen.findByLabelText("Prompt addition"), { target: { value: "Keep it small" } });
  fireEvent.click(await screen.findByLabelText("Create and start"));
  await waitFor(() => assert.equal(created.length, 1));
  const input = calls.find((c) => c.method === "task.create")!.input as Record<string, unknown>;
  assert.equal(input.start, true);
  assert.equal(input.append, "Keep it small");
  assert.deepEqual(created[0], { taskId: "tsk_9", result: { key: "FEAT-1", startError: null } });
});

test("a start that failed reaches onCreated with its error", async () => {
  const { created } = form({ startError: "provider offline" });
  fireEvent.click(await screen.findByRole("checkbox", { name: /Start Build now/ }));
  fireEvent.click(await screen.findByLabelText("Create and start"));
  await waitFor(() => assert.equal(created.length, 1));
  assert.deepEqual(created[0]!.result, { key: "FEAT-1", startError: "provider offline" });
});

test("Create and start into a step whose hooks run first says so, with no error", async () => {
  resetToasts();
  const { created } = form({ startNote: "Build's hooks are running; its agent starts after them" });
  fireEvent.click(await screen.findByRole("checkbox", { name: /Start Build now/ }));
  fireEvent.click(await screen.findByLabelText("Create and start"));
  await waitFor(() => assert.equal(created.length, 1));
  assert.deepEqual(created[0]!.result, { key: "FEAT-1", startError: null });
  assert.deepEqual(toasts, ["Created FEAT-1 · Build's hooks are running; its agent starts after them"]);
});

test("with one Paseo project and none picked, Create uses that project", async () => {
  const { calls } = form({ projectPath: null });
  const create = await screen.findByLabelText("Create task");
  await waitFor(() => assert.ok((screen.getByRole("radio", { name: "repo" }) as unknown as { getAttribute(name: string): string | null }).getAttribute("aria-checked") === "true"));
  fireEvent.click(create);
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.create")));
  assert.equal((calls.find((c) => c.method === "task.create")!.input as Record<string, unknown>).projectPath, "/repo");
});

test("with several projects and none picked, the form says to pick one", async () => {
  form({ projectPath: null, projects: [{ name: "repo", path: "/repo" }, { name: "other", path: "/other" }] });
  assert.ok(await screen.findByText("Pick a project to create the task."));
  fireEvent.click(screen.getByText("other"));
  await waitFor(() => assert.ok(!screen.queryByText("Pick a project to create the task.")));
});

test("with no Paseo projects, the form says to add one in Paseo first", async () => {
  form({ projectPath: null, projects: [] });
  assert.ok(await screen.findByText(/No projects in Paseo yet/));
});

test("New task doesn't offer a track that merges on its own, whose tasks come only from PRs", async () => {
  form();
  assert.ok(await screen.findByText("Decide first"));
  assert.ok(!screen.queryByText("Deps"));
});

test("the All steps pick reaches task.create as the task's models", async () => {
  const { calls } = form();
  fireEvent.click(await screen.findByLabelText(/^All steps provider/));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Claude" }));
  fireEvent.click(await screen.findByLabelText("Create task"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.create")));
  assert.deepEqual((calls.find((c) => c.method === "task.create")!.input as Record<string, unknown>).models, { provider: "claude" });
});

test("a step's pick reaches task.create as the task's step models", async () => {
  const { calls } = form({ trackId: "feature" });
  fireEvent.click(await screen.findByLabelText("Review settings"));
  fireEvent.click(await screen.findByLabelText(/^Review provider/));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Codex" }));
  assert.ok(await screen.findByText("Own settings"));
  fireEvent.click(screen.getByLabelText("Create task"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.create")));
  assert.deepEqual((calls.find((c) => c.method === "task.create")!.input as Record<string, unknown>).stepModels, { review: { provider: "codex" } });
});

test("a kept pick for a step the track no longer has as an agent step doesn't reach task.create", async () => {
  const { calls } = form({ trackId: "feature", stepModels: { gone: { provider: "codex" }, review: { provider: "claude" } } });
  fireEvent.click(await screen.findByLabelText("Create task"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.create")));
  assert.deepEqual((calls.find((c) => c.method === "task.create")!.input as Record<string, unknown>).stepModels, { review: { provider: "claude" } });
});
