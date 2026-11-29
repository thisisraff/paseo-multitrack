import { test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { PromptField } from "../../client/tracks-editor/PromptField.tsx";
import { tracksLibraryRpc, tracksPreviewRpc, tracksPreviewTasksRpc } from "../../shared/rpc.ts";
import { setDoneAction, setPrompt, type TrackDraft } from "../../shared/track-draft.ts";
import { THEME } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

const CAPS = { web: true, compact: false, canPasteDrop: true, canPickFiles: true, canOpenFiles: true, canPlayVideo: false };

const DRAFT: TrackDraft = {
  id: "feature",
  name: "Feature",
  key: "FEAT",
  description: "",
  workspace: "worktree",
  steps: [{ id: "build", name: "Build", exit: "auto", agent: true, prompt: "Build it", inherited: false }],
  done: [{ kind: "archive-workspace" }],
};

function Harness() {
  const [draft, setDraft] = useState(DRAFT);
  return (
    <PromptField
      theme={THEME}
      caps={CAPS}
      draft={draft}
      name="Build"
      value={draft.steps[0]!.prompt ?? ""}
      problems={[]}
      readOnly={false}
      onChange={(text) => setDraft((d) => setPrompt(d, "build", text))}
      previewTarget={{ stepId: "build" }}
    />
  );
}

/** A Done agent action's prompt, the first of Done's actions. */
function ActionHarness() {
  const [draft, setDraft] = useState<TrackDraft>({ ...DRAFT, done: [{ kind: "agent", name: "Retro", prompt: "Write a retro" }] });
  const action = draft.done[0] as { prompt: string };
  return (
    <PromptField
      theme={THEME}
      caps={CAPS}
      draft={draft}
      name="Retro"
      value={action.prompt}
      problems={[]}
      readOnly={false}
      onChange={(prompt) => setDraft((d) => setDoneAction(d, 0, { prompt }))}
      previewTarget={{ doneAction: 0 }}
    />
  );
}

/** The track's tasks the preview offers (`tracks.preview-tasks`). */
const TASKS = [
  { id: "tsk_1", key: "FEAT-1", title: "A task", step: "Build" },
  { id: "tsk_2", key: "FEAT-2", title: "Another", step: "Review" },
];
const previewTasks = (tasks = TASKS) => on(tracksPreviewTasksRpc, () => ({ tasks }));

/** What the fake preview renders: the task, then the targeted prompt of the draft it was sent as a value its placeholder filled. */
const fakePreview = ({ draft, target, taskId }: { draft: TrackDraft; target: { stepId: string } | { doneAction: number }; taskId: string }) => {
  const prompt = "stepId" in target ? draft.steps.find((c) => c.id === target.stepId)?.prompt : (draft.done[target.doneAction] as { prompt?: string } | undefined)?.prompt;
  const parts = [{ text: `${taskId}: ` }, { text: prompt ?? "", placeholder: "{prompt}" }];
  return { prompt: parts.map((p) => p.text).join(""), parts };
};

const previewText = () => (screen.queryByLabelText("Prompt preview") as unknown as { textContent: string | null } | null)?.textContent ?? null;
type Node = { getAttribute(n: string): string | null; textContent: string | null };
const picker = () => screen.getByRole("button", { name: /^Preview with/ }) as unknown as Node;
const tabSelected = (name: string) => (screen.getByRole("tab", { name }) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-selected") === "true";

/** Opens the picker and picks `item`. */
async function pick(item: string) {
  fireEvent.click(await screen.findByRole("button", { name: /^Preview with/ }));
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

test("picking a task from Write switches to Preview, which renders the draft's prompt for it with its filled values tinted", async () => {
  renderWithClient(<Harness />, { rpc: [previewTasks(), on(tracksPreviewRpc, fakePreview)] });
  assert.ok(tabSelected("Write"));
  assert.equal(picker().getAttribute("aria-label"), "Preview with a task");
  await pick("FEAT-1 A task · Build");
  assert.ok(tabSelected("Preview"));
  await waitFor(() => assert.ok(previewText() === "tsk_1: Build it"));
  assert.equal((screen.getByTitle("{prompt}") as unknown as Node).textContent, "Build it", "hovering a filled value shows its placeholder");
  assert.equal(picker().getAttribute("aria-label"), "Preview with FEAT-1 A task");
});

test("the pick stays on Write, and the one preview follows the draft and the task in place", async () => {
  renderWithClient(<Harness />, { rpc: [previewTasks(), on(tracksPreviewRpc, fakePreview)] });
  await pick("FEAT-1 A task · Build");
  await waitFor(() => assert.ok(previewText() === "tsk_1: Build it"));
  fireEvent.click(screen.getByRole("tab", { name: "Write" }));
  fireEvent.change(screen.getByLabelText("Prompt for Build"), { target: { value: "Build it well" } });
  assert.equal(picker().getAttribute("aria-label"), "Preview with FEAT-1 A task");
  fireEvent.click(screen.getByRole("tab", { name: "Preview" }));
  assert.ok(previewText() !== "tsk_1: Build it", "never the preview of the old draft");
  await waitFor(() => assert.ok(previewText() === "tsk_1: Build it well"));
  await pick("FEAT-2 Another · Review");
  await waitFor(() => assert.ok(previewText() === "tsk_2: Build it well"));
  assert.ok(tabSelected("Preview"));
});

test("No task previews the prompt as markdown with its placeholders as written", async () => {
  const asked: unknown[] = [];
  renderWithClient(<Harness />, { rpc: [previewTasks(), on(tracksPreviewRpc, (input) => (asked.push(input), fakePreview(input)))] });
  await pick("FEAT-1 A task · Build");
  await waitFor(() => assert.ok(previewText() === "tsk_1: Build it"));
  await pick("No task · placeholders as written");
  assert.ok(tabSelected("Preview"));
  assert.ok(!screen.queryByLabelText("Prompt preview"));
  assert.ok(screen.getByText("Build it"));
  assert.equal(picker().getAttribute("aria-label"), "Preview with a task");
});

test("the task preview waits for a pause in typing before asking the server", async () => {
  const asked: string[] = [];
  renderWithClient(<Harness />, {
    rpc: [
      previewTasks(),
      on(tracksPreviewRpc, (input) => {
        const answer = fakePreview(input);
        asked.push(answer.prompt.replace(/^tsk_1: /, ""));
        return answer;
      }),
    ],
  });
  await pick("FEAT-1 A task · Build");
  await waitFor(() => assert.ok(previewText() === "tsk_1: Build it"));
  fireEvent.click(screen.getByRole("tab", { name: "Write" }));
  for (const value of ["Build it w", "Build it we", "Build it wel", "Build it well"]) {
    fireEvent.change(screen.getByLabelText("Prompt for Build"), { target: { value } });
  }
  fireEvent.click(screen.getByRole("tab", { name: "Preview" }));
  await waitFor(() => assert.ok(previewText() === "tsk_1: Build it well"));
  assert.deepEqual(asked, ["Build it", "Build it well"]);
});

test("a Done agent action's prompt previews the action", async () => {
  renderWithClient(<ActionHarness />, { rpc: [previewTasks(), on(tracksPreviewRpc, fakePreview)] });
  await pick("FEAT-1 A task · Build");
  await waitFor(() => assert.ok(previewText() === "tsk_1: Write a retro"));
});

test("the picker's tasks come from tracks.preview-tasks, fetched once for the draft's track, and the search narrows them", async () => {
  const { calls } = renderWithClient(<Harness />, { rpc: [previewTasks(), on(tracksPreviewRpc, fakePreview)] });
  fireEvent.click(await screen.findByRole("button", { name: /^Preview with/ }));
  assert.ok(await screen.findByRole("menuitem", { name: "FEAT-2 Another · Review" }));
  fireEvent.change(screen.getByLabelText("Search tasks"), { target: { value: "anoth" } });
  assert.ok(!screen.queryByRole("menuitem", { name: "FEAT-1 A task · Build" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "FEAT-2 Another · Review" }));
  await waitFor(() => assert.ok(previewText() === "tsk_2: Build it"));
  const asked = calls.filter((c) => c.method === "tracks.preview-tasks");
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0]!.input, { trackId: "feature" });
});

// The menus around them take Space, Home and End for their items; react-native-web's TextInput keeps its keys to itself.
test("the menus' search fields keep Space, Home and End for typing", async () => {
  const { unmount } = renderWithClient(<Harness />, { rpc: [previewTasks(), on(tracksPreviewRpc, fakePreview)] });
  fireEvent.click(await screen.findByRole("button", { name: /^Preview with/ }));
  const tasks = await screen.findByLabelText("Search tasks");
  for (const key of [" ", "Home", "End"]) assert.ok(fireEvent.keyDown(tasks, { key }), `${key} in Search tasks`);
  unmount();
  renderWithClient(<Harness />, { rpc: [previewTasks(), on(tracksPreviewRpc, fakePreview)] });
  fireEvent.click(await screen.findByRole("button", { name: "Insert placeholder" }));
  const placeholders = await screen.findByLabelText("Search placeholders");
  for (const key of [" ", "Home", "End"]) assert.ok(fireEvent.keyDown(placeholders, { key }), `${key} in Search placeholders`);
});

test("a track without tasks disables the picker and says why on hover", async () => {
  renderWithClient(<Harness />, { rpc: [previewTasks([]), on(tracksPreviewRpc, fakePreview)] });
  await waitFor(() => assert.equal(picker().getAttribute("aria-disabled"), "true"));
  assert.match(picker().getAttribute("title") ?? "", /needs one of this track's tasks to show the prompt exactly as an agent gets it/);
});

test("with no task picked, Preview places the library prompts and leaves the other placeholders as written", async () => {
  function Library() {
    const [value, setValue] = useState("{prompts.build} for {task.key}, then {prompts.deploy}");
    return <PromptField theme={THEME} caps={CAPS} draft={DRAFT} name="Build" value={value} problems={[]} readOnly={false} onChange={setValue} previewTarget={{ stepId: "build" }} />;
  }
  renderWithClient(<Library />, { rpc: [previewTasks(), on(tracksLibraryRpc, () => ({ prompts: { build: "Build the plan" } }))] });
  fireEvent.click(screen.getByRole("tab", { name: "Preview" }));
  assert.ok(await screen.findByText("Build the plan for {task.key}, then {prompts.deploy}"));
});

test("Insert sits in the editor's toolbar as \"{ }\", and Preview hides the toolbar's editing buttons", async () => {
  renderWithClient(<Harness />, { rpc: [previewTasks()] });
  assert.ok(screen.getByLabelText("Bold (⌘B)"));
  assert.ok(screen.getByLabelText("Insert placeholder"));
  assert.ok(screen.getByText("{ }"), "labelled { } beside the formatting buttons");
  fireEvent.click(screen.getByRole("tab", { name: "Preview" }));
  assert.ok(!screen.queryByLabelText("Bold (⌘B)"));
  assert.ok(!screen.queryByLabelText("Insert placeholder"));
  assert.ok(screen.getByRole("button", { name: /^Preview with/ }), "the task picker stays");
});

test("the footer links to the shipped prompts", () => {
  renderWithClient(<Harness />, { rpc: [previewTasks()] });
  assert.ok(screen.getByRole("link", { name: "See all default prompts" }));
});
