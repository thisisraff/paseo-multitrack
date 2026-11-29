import { test } from "node:test";
import assert from "node:assert/strict";
import type { z } from "zod";
import { TracksEditor } from "../../client/tracks-editor/TracksEditor.tsx";
import { Problems } from "../../client/tracks-editor/fields.tsx";
import { sessionModelsRpc, sessionModesRpc, sessionProvidersRpc, tracksDeleteRpc, tracksGetRpc, tracksListRpc, tracksNewRpc, tracksResetRpc, tracksSaveRpc } from "../../shared/rpc.ts";
import type { TrackDraft } from "../../shared/track-draft.ts";
import { THEME } from "./fixtures.ts";
import { act, fireEvent, on, renderWithClient, screen, TEMPLATES, waitFor, type RpcFake } from "./render.tsx";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";

type Definition = z.output<typeof tracksGetRpc.output>["definition"];

const FEATURE: TrackDraft = {
  id: "feature",
  name: "Feature",
  key: "FEAT",
  description: "Define, plan, build, review and test a feature.",
  workspace: "worktree",
  steps: [
    { id: "define", name: "Define", exit: "auto", agent: true, prompt: "Grill {task.title}", inherited: true },
    { id: "plan", name: "Plan", exit: "approve", agent: true, prompt: "Plan it", inherited: true },
    { id: "build", name: "Build", exit: "auto", agent: true, prompt: "Build {outcome.plan}", inherited: true },
    { id: "review", name: "Review", exit: "auto", agent: true, prompt: "Review it carefully", inherited: true },
    { id: "test", name: "Test", exit: "human", agent: false, changes: "build" },
  ],
  done: [{ kind: "archive-workspace" }],
};

export function definition(draft: TrackDraft = FEATURE, overrides: Partial<Definition> = {}): Definition {
  const templatePrompts = Object.fromEntries(draft.steps.flatMap((c) => (c.inherited && c.prompt !== undefined ? [[c.id, c.prompt]] : [])));
  const template = draft.template === undefined && Object.keys(templatePrompts).length === 0 ? null : { id: draft.template ?? draft.id, name: "Feature" };
  return { draft, source: "builtin", file: null, token: "none", fileError: null, template, templatePrompts, templateHooks: {}, lastTaskNumber: null, taskCounts: {}, runningAgents: 0, ...overrides };
}

const CAPS = { web: true, compact: false, canPasteDrop: true, canPickFiles: true, canOpenFiles: true, canPlayVideo: false };

/** The text in a step's prompt editor. */
export function promptValue(step: string): string {
  return valueOf(`Prompt for ${step}`);
}

export function renderEditor(def: Definition = definition(), extra: Parameters<typeof renderWithClient>[1] = {}) {
  let back = 0;
  const result = renderWithClient(<TracksEditor theme={THEME} caps={CAPS} trackId={def.draft.id} onBack={() => back++} />, {
    rpc: [on(tracksGetRpc, () => ({ definition: def, dir: "/home/me/.paseo/plugin-data/multitrack/tracks" })), ...(extra.rpc ?? [])],
  });
  return { ...result, back: () => back };
}

const attr = (label: string | RegExp, name: string) => (screen.getByLabelText(label) as unknown as { getAttribute(n: string): string | null }).getAttribute(name);
const disabled = (label: string) => attr(label, "aria-disabled") === "true";
const selected = (label: string) => attr(label, "aria-current") === "true";
const valueOf = (label: string) => (screen.getByLabelText(label) as unknown as { value: string }).value;
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
/** Opens a menu by its trigger's label and picks an item. */
async function pick(trigger: string | RegExp, item: string | RegExp) {
  fireEvent.click(screen.getByLabelText(trigger));
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}
const openSettings = async () => fireEvent.click(await screen.findByRole("button", { name: /^Track settings/ }));
const closeDialog = () => fireEvent.click(screen.getByLabelText("Close"));
/** The labels of the selected step's hooks in its run order. */
const hookRows = () => screen.queryAllByLabelText(/^Hook \d+:/).map((n) => (n as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-label"));
/** The labels of Done's actions in its run order. */
const actionRows = () => screen.queryAllByLabelText(/^Action \d+:/).map((n) => (n as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-label"));
const saving = (saved: TrackDraft[]) => on(tracksSaveRpc, (input) => (saved.push(input.draft), { definition: definition(input.draft) }));

// --- Top bar and track switcher ---

test("the flow band shows the track between Backlog and Done, and the editor opens on the first step's prompt", async () => {
  renderEditor();
  assert.ok(await screen.findByLabelText("Step Review"));
  assert.ok(screen.queryByLabelText("Step Backlog"));
  assert.ok(screen.queryByLabelText("Step Done"));
  assert.ok(selected("Step Define"));
  assert.ok(selected("Prompt"));
  assert.equal(promptValue("Define"), "Grill {task.title}");
  assert.ok(screen.getByText("New worktree · based on Feature · Built-in, no file yet"));
  assert.ok(screen.getByText("FEAT"), "the key pill");
});

test("the track switcher lists every track and New track", async () => {
  renderEditor();
  await screen.findByLabelText("Step Review");
  fireEvent.click(screen.getByLabelText("Switch track"));
  for (const name of ["Feature", "Bug fix", "Quick fix", "Research", "New track"]) assert.ok(await screen.findByRole("menuitem", { name }), name);
});

test("← Tasks goes back to the board", async () => {
  const { back } = renderEditor();
  fireEvent.click(await screen.findByLabelText("← Tasks"));
  assert.equal(back(), 1);
});

test("switching tracks or going back with unsaved edits asks in a dialog before discarding them", async () => {
  const { back } = renderEditor();
  await screen.findByLabelText("Step name");
  type("Step name", "Grill it");
  await pick("Switch track", "Bug fix");
  assert.ok(screen.queryByText(/unsaved changes/), "asks first");
  fireEvent.click(screen.getByLabelText("Keep editing"));
  assert.ok(!screen.queryByText(/unsaved changes/));
  assert.equal(valueOf("Step name"), "Grill it");
  fireEvent.click(screen.getByLabelText("← Tasks"));
  fireEvent.click(screen.getByLabelText("Keep editing"));
  assert.equal(back(), 0);
  fireEvent.click(screen.getByLabelText("← Tasks"));
  fireEvent.click(screen.getByLabelText("Discard and leave"));
  assert.equal(back(), 1);
});

test("the leave dialog's Save saves the track, then leaves", async () => {
  const saved: TrackDraft[] = [];
  const { back } = renderEditor(definition(), { rpc: [saving(saved)] });
  await screen.findByLabelText("Step name");
  type("Step name", "Grill it");
  fireEvent.click(screen.getByLabelText("← Tasks"));
  fireEvent.click(screen.getByLabelText("Save and leave"));
  await waitFor(() => assert.equal(back(), 1));
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.steps[0]!.name, "Grill it");
});

test("the leave dialog's Save goes through the stranded-tasks dialog, and a track with problems stays open to fix them", async () => {
  const saved: TrackDraft[] = [];
  const { back } = renderEditor(definition(undefined, { taskCounts: { test: 2 } }), { rpc: [saving(saved)] });
  fireEvent.click(await screen.findByLabelText("Step Test"));
  fireEvent.click(screen.getByLabelText("Remove Test"));
  await pick("Switch track", "Bug fix");
  fireEvent.click(screen.getByLabelText("Save and leave"));
  assert.ok(await screen.findByText(/test: 2 tasks → move to/));
  assert.equal(back(), 0);
  fireEvent.click(screen.getByLabelText("test → Done"));
  fireEvent.click(screen.getByLabelText("Move tasks and save"));
  await waitFor(() => assert.equal(saved.length, 1));
  await waitFor(() => assert.ok(!screen.queryByLabelText("Step Define"), "it left for Bug fix"));
});

test("Save in the leave dialog doesn't save a track with problems: it stays open", async () => {
  const { back, calls } = renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  type("Prompt for Review", "");
  fireEvent.click(screen.getByLabelText("← Tasks"));
  fireEvent.click(screen.getByLabelText("Save and leave"));
  assert.ok(!screen.queryByText(/unsaved changes\. Leaving/), "the dialog closes");
  assert.equal(back(), 0);
  assert.ok(!calls.some((c) => c.method === "tracks.save"));
  assert.ok(screen.getByLabelText("1 problem to fix"));
});

test("closing or reloading the window with unsaved edits asks first", async () => {
  renderEditor();
  await screen.findByLabelText("Step name");
  const win = globalThis as unknown as EventTarget;
  const unload = () => {
    const event = new Event("beforeunload", { cancelable: true });
    win.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(unload(), false, "nothing to lose");
  type("Step name", "Grill it");
  assert.equal(unload(), true);
});

test("a prompt's Reset to template only changes the draft", async () => {
  const { calls } = renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  type("Prompt for Review", "Mine");
  fireEvent.click(screen.getByLabelText("Reset Review to template"));
  assert.equal(promptValue("Review"), "Review it carefully");
  assert.ok(!calls.some((c) => c.method === "tracks.save" || c.method === "tracks.reset"), "nothing is written");
});

test("discarding unsaved edits to switch tracks opens the other track", async () => {
  const { calls } = renderEditor();
  await screen.findByLabelText("Step name");
  type("Step name", "Grill it");
  await pick("Switch track", "Bug fix");
  assert.ok(!calls.some((c) => c.method === "tracks.get" && (c.input as { trackId: string }).trackId === "bugfix"));
  fireEvent.click(screen.getByLabelText("Discard and leave"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "tracks.get" && (c.input as { trackId: string }).trackId === "bugfix")));
  assert.ok(!screen.queryByText(/unsaved changes/));
});

// --- Flow band ---

test("a flow card says how its step moves on, counts its hooks and marks a problem", async () => {
  const steps = FEATURE.steps.map((c) => (c.id === "test" ? { ...c, before: [{ kind: "script" as const, name: "Lint", command: "lint" }] } : c));
  renderEditor(definition({ ...FEATURE, steps }));
  await screen.findByLabelText("Step Review");
  assert.ok(screen.getByText("✋ you approve"), "Plan waits for your approval");
  assert.equal(screen.getAllByText("→ automatic").length, 3);
  assert.ok(screen.getByText("waits for you"));
  assert.ok(screen.getByText("1 hook"));
  assert.ok(screen.getByText("Snapshot · 1 action"), "Done's summary");
  assert.ok(!screen.queryByLabelText("Has problems"));
  fireEvent.click(screen.getByLabelText("Step Review"));
  type("Prompt for Review", "");
  assert.ok(await screen.findByLabelText("Has problems"));
});

test("arcs show a Request changes step", async () => {
  renderEditor();
  assert.ok(await screen.findByText("Test → Build · changes"));
});

test("Backlog can't be selected; picking a step selects its own work, and Done its first action", async () => {
  renderEditor();
  await screen.findByLabelText("Step Backlog");
  assert.ok(disabled("Step Backlog"));
  fireEvent.click(screen.getByLabelText("Step Review"));
  assert.ok(selected("Step Review"));
  assert.equal(promptValue("Review"), "Review it carefully");
  assert.ok(screen.queryByText(/from the Feature template/));
  fireEvent.click(screen.getByLabelText("Step Test"));
  assert.ok(selected("You"));
  fireEvent.click(screen.getByLabelText("Step Done"));
  assert.ok(selected("Action 1: Archive the workspace"));
  assert.ok(screen.getByText("End of the track"));
});

test("← → and Remove show under the selected card and a focused one, without the arrow the first and last can't use", async () => {
  renderEditor();
  await screen.findByLabelText("Step Define");
  assert.ok(!screen.queryByLabelText("Move Define left"), "the first step can't go left");
  assert.ok(screen.getByLabelText("Move Define right"));
  assert.ok(!screen.queryByLabelText("Move Review left"), "only the selected card shows its controls");
  fireEvent.focus(screen.getByLabelText("Step Review"));
  assert.ok(screen.getByLabelText("Move Review left"));
  assert.ok(screen.getByLabelText("Remove Review"));
  fireEvent.click(screen.getByLabelText("Step Test"));
  assert.ok(!screen.queryByLabelText("Move Test right"), "the last step can't go right");
  fireEvent.click(screen.getByLabelText("Move Test left"));
  assert.ok(screen.getByText("Step 4 of 5 · test"));
  assert.ok(!screen.queryByLabelText("Remove Backlog"));
  assert.ok(!screen.queryByLabelText("Remove Done"));
});

test("the + on an arrow adds a step, with its id from its name and a starter prompt, and selects it", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Add a step after Review"));
  type("New step name", "Security review");
  fireEvent.click(screen.getByLabelText("Add step"));
  assert.ok(await screen.findByLabelText("Step Security review"));
  assert.ok(selected("Step Security review"));
  assert.ok(screen.getByText("Step 5 of 6 · security-review"));
  assert.match(promptValue("Security review"), /^Work on \{task\.key\}: \{task\.title\}/);
  assert.ok(screen.getByText("Outcome instructions are added for you"));
  assert.ok(!screen.queryByLabelText(/to fix$/), "it checks clean");
});

test("the + on an arrow can add a script step", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Add a step after Review"));
  type("New step name", "Lint");
  fireEvent.click(screen.getByRole("radio", { name: "Script" }));
  fireEvent.click(screen.getByLabelText("Add step"));
  assert.ok(await screen.findByLabelText("Step Lint"));
  assert.ok(screen.getByLabelText("Runs: Script"));
});

test("a step switched to a script and back to an agent gets its own prompt back", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  type("Prompt for Review", "My own review");
  await pick("Runs: Agent", "Script");
  await pick("Runs: Script", "Agent");
  await waitFor(() => assert.equal(promptValue("Review"), "My own review"));
});

test("a step saved as a script and switched back to an agent doesn't get its unsaved prompt back", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition(), { rpc: [saving(saved)] });
  fireEvent.click(await screen.findByLabelText("Step Review"));
  type("Prompt for Review", "My own review");
  await pick("Runs: Agent", "Script");
  type("Command of Review", "npm test");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  await pick("Runs: Script", "Agent");
  assert.notEqual(promptValue("Review"), "My own review");
});

test("a script step switched to a human step and back keeps its command, optional and Issues route", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  await pick("Runs: Agent", "Script");
  type("Command of Review", "npm test");
  fireEvent.click(screen.getByRole("checkbox", { name: /^Optional: skipped when the project lacks/ }));
  await pick("Issues: Stay (needs you)", "Build");
  await pick("Runs: Script", "You");
  await pick("Runs: You", "Script");
  assert.equal(valueOf("Command of Review"), "npm test");
  assert.ok(screen.getByLabelText("Issues: Build"));
  assert.equal((screen.getByRole("checkbox", { name: /^Optional: skipped when the project lacks/ }) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-checked"), "true");
});

test("removing a step that holds tasks asks where they go before saving, then sends the moves", async () => {
  const saved: { moves: unknown[]; stopRunning: boolean }[] = [];
  const def = definition(undefined, { taskCounts: { test: 2 } });
  renderEditor(def, { rpc: [on(tracksSaveRpc, (input) => (saved.push(input), { definition: { ...def, draft: input.draft, taskCounts: { done: 2 } } }))] });
  fireEvent.click(await screen.findByLabelText("Step Test"));
  fireEvent.click(screen.getByLabelText("Remove Test"));
  assert.ok(selected("Step Define"), "the selection moves to the first step");
  fireEvent.click(screen.getByLabelText("Save"));
  assert.ok(await screen.findByText(/test: 2 tasks → move to/));
  assert.ok(disabled("Move tasks and save"));
  assert.equal(saved.length, 0);
  fireEvent.click(screen.getByLabelText("test → Done"));
  fireEvent.click(screen.getByLabelText("Move tasks and save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0]!.moves, [{ from: "test", to: "done" }]);
  assert.equal(saved[0]!.stopRunning, true);
});

// --- Parameters panel ---

test("Moves on and Session open menus that edit the step; a step that continues another uses its agent", async () => {
  renderEditor(definition(), { rpc: sessionLists });
  fireEvent.click(await screen.findByLabelText("Step Review"));
  assert.ok(screen.getByText("Step 4 of 5 · review"));
  await pick("Moves on: Automatic", "You approve");
  assert.equal(screen.getAllByText("✋ you approve").length, 2);
  assert.ok(await screen.findByLabelText(/^Agent provider/), "its own agent settings");
  await pick("Session: New agent", "Continue Build");
  assert.ok(screen.getByText("Agent: uses Build's agent"));
  assert.ok(!screen.queryByLabelText(/^Agent provider/), "it keeps Build's agent");
});

test("routes read as what each outcome means, and a human step routes only done", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  assert.ok(screen.getByText("When it reports"));
  for (const text of ["finished its work", "needs your answer", "can't continue", "found blockers"]) assert.ok(screen.getByText(text), text);
  await pick("Issues: Stay (needs you)", "Build");
  assert.ok(await screen.findByText("Review → Build · issues"), "the route draws a sent-back arc");
  fireEvent.click(screen.getByLabelText("Step Test"));
  assert.ok(screen.getByText("When you finish it"));
  assert.ok(screen.getByText("finished its work"));
  assert.ok(!screen.queryByText("needs your answer"));
});

test("picking Script for a step shows its command, time limit and optional, routes Done and Issues, and saves script:", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition(), { rpc: [saving(saved)] });
  fireEvent.click(await screen.findByLabelText("Step Review"));
  await pick("Runs: Agent", "Script");
  type("Command of Review", "npm test");
  assert.ok(screen.getByLabelText("Time limit of Review"));
  assert.ok(selected("Command"));
  assert.ok(screen.getByText("found blockers"));
  assert.ok(!screen.queryByText("needs your answer"), "a script ends done or issues");
  assert.ok(screen.getByText("Exit 0 is done; any other exit code is issues."));
  assert.ok(!screen.queryByLabelText("Prompt for Review"));
  assert.ok(!screen.queryByLabelText(/^Moves on/), "no exit rule");
  assert.ok(!screen.queryByText(/Confirm: waits for you/));
  assert.ok(screen.getByText("⌘ runs a command"), "the flow card marks it");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  const review = saved[0]!.steps.find((c) => c.id === "review")!;
  assert.deepEqual([review.agent, review.script, review.prompt, review.exit], [false, { command: "npm test" }, undefined, undefined]);
});

test("a script step keeps a question route its file sets, so it can be cleared", async () => {
  const steps = FEATURE.steps.map((c) => (c.id === "review" ? { id: "review", name: "Review", agent: false, script: { command: "npm test" }, routes: { question: "build" } } : c));
  renderEditor(definition({ ...FEATURE, steps }));
  fireEvent.click(await screen.findByLabelText("Step Review"));
  assert.ok(!screen.queryByLabelText(/^Blocked:/));
  await pick("Question: Build", "Stay (needs you)");
  assert.ok(!screen.queryByLabelText(/^Question:/));
});

test("Optional shows on agent steps and on human steps with hooks, each saying what it means", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition(), { rpc: [saving(saved)] });
  fireEvent.click(await screen.findByLabelText("Step Review"));
  assert.ok(screen.getByText(/skipped when its prompt needs a project command the project lacks/));
  fireEvent.click(screen.getByLabelText("Step Test"));
  assert.ok(!screen.queryByText(/^Optional$/), "a human step without hooks has nothing to skip");
  await pick("+ Hook", "Project command");
  type("Name of the project command", "deploy");
  fireEvent.click(screen.getByLabelText("Add the hook"));
  assert.ok(screen.getByText(/skipped when every one of its hooks was skipped/));
  fireEvent.click(screen.getByText(/^Optional$/));
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.equal(saved[0]!.steps.find((c) => c.id === "test")!.optional, true);
  fireEvent.click(screen.getByLabelText("Hook 1: Deploy"));
  fireEvent.click(screen.getByLabelText("Remove Deploy"));
  assert.ok(!screen.queryByText(/^Optional$/));
});

// --- Run order ---

test("a step's hooks are added from + Hook, selected, filled in and sent on Save, in order", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition(), { rpc: [saving(saved)] });
  fireEvent.click(await screen.findByLabelText("Step Test"));
  await pick("+ Hook", "Agent");
  assert.ok(selected("Hook 1: Agent"), "an added hook is selected");
  type("Name of hook 1", "QA");
  type("Prompt for QA", "Record {outcome.build}");
  await pick("+ Hook", "Script");
  type("Command of hook 2", "npm run lint");
  type("Time limit of hook 2", "5");
  assert.deepEqual(hookRows(), ["Hook 1: QA", "Hook 2: npm run lint"]);
  fireEvent.click(screen.getByLabelText("Move npm run lint up"));
  assert.deepEqual(hookRows(), ["Hook 1: npm run lint", "Hook 2: QA"]);
  assert.ok(selected("Hook 1: npm run lint"), "a moved hook stays selected");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0]!.steps.find((c) => c.id === "test")!.before, [
    { kind: "script", name: "", command: "npm run lint", timeoutMinutes: 5 },
    { kind: "agent", name: "QA", prompt: "Record {outcome.build}" },
  ]);
  fireEvent.click(screen.getByLabelText("Step Review"));
  assert.deepEqual(hookRows(), [], "Review has no hooks");
});

test("an inherited hook agent says so, offers Reset to template once edited, and can be added back after removing it", async () => {
  const plan = { kind: "agent" as const, name: "Deploy plan", prompt: "{prompts.deploy}", optional: true as const };
  const steps = [...FEATURE.steps, { id: "deploy", name: "Deploy", agent: false, exit: "human" as const, optional: true as const, before: [{ ...plan, inherited: true as const }] }];
  renderEditor(definition({ ...FEATURE, steps }, { templateHooks: { deploy: [plan] } }));
  fireEvent.click(await screen.findByLabelText("Step Deploy"));
  assert.ok(screen.getByText("inherited"));
  fireEvent.click(screen.getByLabelText("Hook 1: Deploy plan"));
  assert.ok(screen.getByText(/from the Feature template/));
  type("Prompt for Deploy plan", "Mine: {prompts.deploy}");
  assert.ok(!screen.queryByText("inherited"));
  fireEvent.click(screen.getByLabelText("Reset Deploy plan to template"));
  assert.equal(promptValue("Deploy plan"), "{prompts.deploy}");
  assert.ok(screen.getByText("inherited"));
  fireEvent.click(screen.getByLabelText("Remove Deploy plan"));
  assert.ok(selected("You"), "removing the selected hook selects the step's own work");
  await pick("+ Hook", "Deploy plan (template)");
  assert.deepEqual(hookRows(), ["Hook 1: Deploy plan"]);
  assert.ok(screen.getByText("inherited"));
});

test("+ Hook offers ready-made hooks that ask for the project prompt's or command's name", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition(), { rpc: [saving(saved)] });
  fireEvent.click(await screen.findByLabelText("Step Test"));
  await pick("+ Hook", "Agent on a project prompt");
  type("Name of the project prompt", "deploy");
  fireEvent.click(screen.getByLabelText("Add the hook"));
  await pick("+ Hook", "Project command");
  assert.ok(disabled("Add the hook"), "it needs a name first");
  type("Name of the project command", "deploy");
  fireEvent.click(screen.getByLabelText("Add the hook"));
  assert.deepEqual(hookRows(), ["Hook 1: Deploy plan", "Hook 2: Deploy"]);
  assert.equal(screen.getAllByText("optional").length, 2, "both are optional");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0]!.steps.find((c) => c.id === "test")!.before, [
    { kind: "agent", name: "Deploy plan", prompt: "{prompts.deploy}", optional: true },
    { kind: "script", name: "Deploy", command: "{commands.deploy}", optional: true },
  ]);
});

test("discarding a removed hook brings it back", async () => {
  const hook = (name: string) => ({ kind: "script" as const, name, command: name.toLowerCase() });
  const steps = FEATURE.steps.map((c) => (c.id === "test" ? { ...c, before: [hook("Lint"), hook("Fmt")] } : c));
  renderEditor(definition({ ...FEATURE, steps }));
  fireEvent.click(await screen.findByLabelText("Step Test"));
  fireEvent.click(screen.getByLabelText("Hook 2: Fmt"));
  fireEvent.click(screen.getByLabelText("Remove Fmt"));
  assert.deepEqual(hookRows(), ["Hook 1: Lint"]);
  fireEvent.click(screen.getByLabelText("Discard changes"));
  assert.deepEqual(hookRows(), ["Hook 1: Lint", "Hook 2: Fmt"]);
});

test("a duplicate hook name marks its run order item and disables Save", async () => {
  const steps = FEATURE.steps.map((c) => (c.id === "test" ? { ...c, before: [{ kind: "agent" as const, name: "QA", prompt: "Check it" }] } : c));
  renderEditor(definition({ ...FEATURE, steps }));
  fireEvent.click(await screen.findByLabelText("Step Test"));
  await pick("+ Hook", "Agent");
  type("Name of hook 2", "QA");
  type("Prompt for QA", "Check again");
  assert.ok(await screen.findByText('test: two before sessions are named "QA"'));
  assert.ok(disabled("Save"));
});

// --- Save bar and problems ---

test("the save bar shows only with unsaved changes; saving sends the draft with the file's token, then refreshes the board", async () => {
  const saved: unknown[] = [];
  const def = definition(undefined, { token: "abc" });
  const { calls } = renderEditor(def, {
    rpc: [
      on(tracksSaveRpc, (input) => {
        saved.push(input);
        return { definition: { ...def, token: "def", draft: input.draft } };
      }),
    ],
  });
  fireEvent.click(await screen.findByLabelText("Step Build"));
  assert.ok(!screen.queryByLabelText("Save"), "nothing to save yet");
  type("Step name", "Code it");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  const input = saved[0] as { draft: TrackDraft; token: string; moves: unknown[] };
  assert.equal(input.token, "abc");
  assert.deepEqual(input.moves, []);
  assert.equal(input.draft.steps.find((c) => c.id === "build")!.name, "Code it");
  await waitFor(() => assert.ok(calls.filter((c) => c.method === "tracks.list").length >= 2));
  await waitFor(() => assert.ok(!screen.queryByLabelText("Save"), "saved: the bar goes"));
  // The press event isn't taken for save's `after` callback.
  assert.ok(!screen.queryByRole("alert"), "no error after a successful save");
});

test("an edit made while a save is in flight survives the save", async () => {
  const def = definition(undefined, { token: "abc" });
  let finish: () => void = () => {};
  renderEditor(def, {
    rpc: [on(tracksSaveRpc, (input) => new Promise((resolve) => (finish = () => resolve({ definition: { ...def, token: "def", draft: input.draft } }))))],
  });
  await screen.findByLabelText("Step name");
  type("Step name", "Saved");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.ok(screen.queryByLabelText("Saving…")));
  type("Step name", "Typed meanwhile");
  await act(async () => finish());
  await waitFor(() => assert.ok(!screen.queryByLabelText("Saving…")));
  assert.equal(valueOf("Step name"), "Typed meanwhile");
  assert.ok(!disabled("Save"), "the newer edit is still unsaved");
});

test("the save bar's problem count lists each error by place, and picking one selects its hook", async () => {
  const steps = FEATURE.steps.map((c) => (c.id === "test" ? { ...c, before: [{ kind: "agent" as const, name: "QA", prompt: "Check it" }, { kind: "script" as const, name: "Lint", command: "lint", timeoutMinutes: 900 }] } : c));
  renderEditor(definition({ ...FEATURE, steps }));
  await screen.findByLabelText("1 problem to fix");
  await pick("1 problem to fix", /^Test · hook Lint: /);
  assert.ok(selected("Step Test"));
  assert.ok(selected("Hook 2: Lint"));
  assert.ok(screen.getByLabelText("Command of hook 2"));
  assert.ok(screen.getByText(/time limit is 1 to 240 minutes/), "the problem shows on the hook's body");
});

test("a problem on one of Done's actions selects that action", async () => {
  renderEditor(definition({ ...FEATURE, done: [{ kind: "archive-workspace" }, { kind: "archive-sessions" }] }));
  await screen.findByLabelText("1 problem to fix");
  await pick("1 problem to fix", /^Done · Archive the sessions: /);
  assert.ok(selected("Action 2: Archive the sessions"));
});

test("an error no control owns opens Track settings, which shows it, and marks the Track settings button", async () => {
  renderEditor(definition({ ...FEATURE, id: "Not An Id" }));
  assert.ok(await screen.findByRole("button", { name: "Track settings, with problems" }));
  await pick("1 problem to fix", /^Track settings: id: track ids are lowercase/);
  assert.ok(await screen.findByText(/id: track ids are lowercase/), "in Track settings");
  assert.ok(screen.getByLabelText("Track name"));
});

test("a problem in the draft shows where it is and disables Save", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  type("Prompt for Review", "");
  assert.ok(await screen.findByText(/an agent step needs a prompt/));
  assert.ok(disabled("Save"));
  assert.ok(screen.getByLabelText("1 problem to fix"));
});

test("only a warning from an inherited prompt says In the inherited prompt", async () => {
  renderWithClient(
    <Problems
      theme={THEME}
      problems={[
        { message: "old hook left out", severity: "warning" },
        { message: "uses {task.titel}", severity: "warning", inherited: true },
      ]}
    />,
  );
  assert.ok(screen.getByText("old hook left out"));
  assert.ok(screen.getByText("In the inherited prompt: uses {task.titel}"));
});

test("with no unsaved edits the editor follows the file; with edits a new file opens the changed-on-disk dialog", async () => {
  const renamed = (name: string): TrackDraft => ({ ...FEATURE, steps: FEATURE.steps.map((c) => (c.id === "define" ? { ...c, name } : c)) });
  let current = definition(undefined, { token: "one" });
  const { client } = renderWithClient(<TracksEditor theme={THEME} caps={CAPS} trackId="feature" onBack={() => {}} />, {
    rpc: [on(tracksGetRpc, () => ({ definition: current, dir: "/tracks" }))],
  });
  await screen.findByLabelText("Step name");
  current = definition(renamed("Grill"), { token: "two" });
  await act(() => client.invalidateQueries());
  await waitFor(() => assert.equal(valueOf("Step name"), "Grill"));
  assert.ok(!screen.queryByText(/changed on disk/));

  type("Step name", "Mine");
  current = definition(renamed("Theirs"), { token: "three" });
  await act(() => client.invalidateQueries());
  assert.ok(await screen.findByText(/changed on disk/));
  assert.equal(valueOf("Step name"), "Mine");
  fireEvent.click(screen.getByLabelText("Discard mine"));
  await waitFor(() => assert.equal(valueOf("Step name"), "Theirs"));
});

// --- Prompt body ---

test("the prompt body is headed with its name, its line count and where it comes from", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  assert.ok(screen.getByText("Review's prompt"));
  assert.ok(screen.getByText("1 line · from the Feature template"));
  assert.ok(!screen.queryByLabelText("Reset Review to template"), "nothing to reset while it inherits");
  type("Prompt for Review", "Review it.\nCarefully.");
  assert.ok(screen.getByText("2 lines · edited from template"));
  fireEvent.click(screen.getByLabelText("Reset Review to template"));
  assert.equal(promptValue("Review"), "Review it carefully");
});

test("a step's Reset to template puts the template's reference back: Review's lead-in and {prompts.review}", async () => {
  const lead = "Build reported:\n\n{outcome.build}\n\n{prompts.review}";
  const draft: TrackDraft = { ...FEATURE, steps: FEATURE.steps.map((c) => (c.id === "review" ? { ...c, prompt: lead } : c)) };
  renderEditor(definition(draft));
  fireEvent.click(await screen.findByLabelText("Step Review"));
  type("Prompt for Review", "Mine");
  fireEvent.click(screen.getByLabelText("Reset Review to template"));
  assert.equal(promptValue("Review"), lead);
});

test("the footer says outcome instructions are added for you, and that { opens the placeholders", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  assert.ok(screen.getByText("Outcome instructions are added for you"));
  assert.ok(screen.getByLabelText(/^Multitrack already tells the agent how to report its outcome/), "the full sentence is on hover");
  assert.ok(screen.getByText(/Type \{ for placeholders/));
  assert.ok(!screen.queryByText(/^Multitrack already tells the agent/), "the sentence left the header");
});

test("an unknown placeholder is flagged on its line with a did-you-mean while you type", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  type("Prompt for Review", "Review it.\n{task.titel}");
  assert.ok(await screen.findByText(/prompt uses \{task\.titel\}, which isn't a placeholder \(line 2; did you mean \{task\.title\}\?\)/));
});

/** The selected range of a text field. */
const selectionOf = (label: string) => {
  const field = screen.getByLabelText(label) as unknown as { selectionStart: number; selectionEnd: number };
  return [field.selectionStart, field.selectionEnd];
};

/** The Insert menu's rows, by the placeholder each inserts. */
const menuRows = () => screen.queryAllByRole("menuitem").map((n) => (n as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-label"));

test("the Insert menu lists every placeholder in four groups, narrows by search, and inserts at the cursor", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  type("Prompt for Review", "");
  fireEvent.click(screen.getByLabelText("Insert placeholder"));
  assert.ok(await screen.findByRole("menuitem", { name: "{task.key}" }));
  for (const group of ["The task", "This run", "Reports", "Project"]) assert.ok(screen.getByText(group), group);
  assert.ok(screen.getByText("Plan's latest report"), "every row says what it gives");
  assert.ok(!screen.queryByRole("menuitem", { name: "{outcome.test}" }), "a human step reports no outcome");
  type("Search placeholders", "out");
  assert.deepEqual(menuRows(), ["{prev.outcome}", "{outcome.define}", "{outcome.plan}", "{outcome.build}", "{outcome.review}"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "{outcome.plan}" }));
  await waitFor(() => assert.equal(promptValue("Review"), "{outcome.plan}"));
  assert.ok(!screen.queryByRole("menuitem"), "picking one closes the menu");
  fireEvent.click(screen.getByLabelText("Insert placeholder"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "{commands.name}" }));
  await waitFor(() => assert.equal(promptValue("Review"), "{outcome.plan}{commands.name}"));
  assert.deepEqual(selectionOf("Prompt for Review"), [24, 28], "the name is selected, ready to type over");
});

test("typing { opens the placeholders at the cursor, narrowed as you type; the arrows pick and Enter or Tab inserts", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  const field = screen.getByLabelText("Prompt for Review");
  type("Prompt for Review", "Plan: {out");
  const options = () => screen.queryAllByRole("option").map((n) => (n as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-label"));
  assert.deepEqual(options(), ["{prev.outcome}", "{outcome.define}", "{outcome.plan}", "{outcome.build}", "{outcome.review}"]);
  assert.equal(attr("{prev.outcome}", "aria-selected"), "true");
  fireEvent.keyDown(field, { key: "ArrowDown" });
  fireEvent.keyDown(field, { key: "ArrowDown" });
  assert.equal(attr("{outcome.plan}", "aria-selected"), "true");
  fireEvent.keyDown(field, { key: "Enter" });
  assert.equal(promptValue("Review"), "Plan: {outcome.plan}");
  assert.deepEqual(options(), [], "it closes once inserted");
  type("Prompt for Review", "Plan: {outcome.plan} {ro");
  fireEvent.keyDown(field, { key: "Tab" });
  assert.equal(promptValue("Review"), "Plan: {outcome.plan} {round}");
  type("Prompt for Review", "{ta");
  assert.ok(options().length > 0);
  fireEvent.keyDown(field, { key: "Escape" });
  assert.deepEqual(options(), [], "Escape closes it");
  assert.equal(promptValue("Review"), "{ta", "and leaves the text");
});

test("a script hook's command has an Insert menu with only the project command", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Test"));
  await pick("+ Hook", "Script");
  fireEvent.click(screen.getByLabelText("Insert placeholder"));
  assert.ok(await screen.findByRole("menuitem", { name: "{commands.name}" }));
  assert.deepEqual(menuRows(), ["{commands.name}"]);
  assert.ok(screen.getByText("Project"));
  fireEvent.click(screen.getByRole("menuitem", { name: "{commands.name}" }));
  await waitFor(() => assert.equal(valueOf("Command of hook 1"), "{commands.name}"));
  await waitFor(() => assert.deepEqual(selectionOf("Command of hook 1"), [10, 14]));
});

test("a prompt previews through the task picker beside Write | Preview, which a track without tasks turns off", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  assert.equal(screen.getAllByRole("button", { name: /^Preview with/ }).length, 1, "one picker, no header button");
  await waitFor(() => assert.equal(attr("Preview with a task", "aria-disabled"), "true"));
  assert.match(attr("Preview with a task", "title") ?? "", /needs one of this track's tasks to show the prompt exactly as an agent gets it/);
  assert.ok(!screen.queryByText(/needs one of this track's tasks/), "no separate preview section");
});

test("your own step's body explains it, and says where Request changes sends the task", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Test"));
  assert.ok(screen.getByText(/You do this step yourself.*Request changes sends it to Build\./));
});

// --- Track settings and ⋯ ---

test("changing the key prefix in Track settings warns how many cards are renamed", async () => {
  renderEditor(definition(undefined, { taskCounts: { backlog: 2, build: 1 }, lastTaskNumber: 12 }));
  await openSettings();
  type("Key prefix", "FT");
  assert.ok(await screen.findByText("3 cards will be renamed FEAT-12 → FT-12"));
});

test("clearing the key prefix falls back to the template's key, so no cards are renamed", async () => {
  renderEditor(definition(undefined, { taskCounts: { backlog: 2 }, lastTaskNumber: 12 }));
  await openSettings();
  type("Key prefix", "");
  await waitFor(() => assert.equal(attr("Key prefix", "placeholder"), "FEAT"));
  assert.ok(!screen.queryByText(/will be renamed/));
});

test("clearing the key prefix of a differently named track based on a template falls back to its own id, not the template's key", async () => {
  renderEditor(definition({ ...FEATURE, id: "my-feature", name: "My feature", key: "MYFEATURE", template: "feature" }, { source: "customized", file: "my-feature.yaml", token: "abc", taskCounts: { backlog: 2 }, lastTaskNumber: 12 }));
  await openSettings();
  type("Key prefix", "");
  await waitFor(() => assert.equal(attr("Key prefix", "placeholder"), "MYFEATURE"));
  assert.ok(!screen.queryByText(/will be renamed/));
});

test("⌘S saves while a field in the Track settings panel has focus", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition(), { rpc: [saving(saved)] });
  await openSettings();
  type("Key prefix", "FT");
  (screen.getByLabelText("Key prefix") as unknown as { focus(): void }).focus();
  const dom = globalThis as unknown as { document: EventTarget; KeyboardEvent: new (type: string, init: object) => Event };
  const event = new dom.KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true });
  dom.document.dispatchEvent(event);
  assert.ok(event.defaultPrevented, "keeps the browser's Save page");
  await waitFor(() => assert.equal(saved[0]?.key, "FT"));
});

test("Reset to template with unsaved edits asks in a dialog before discarding them", async () => {
  const resets: unknown[] = [];
  const def = definition(undefined, { source: "customized", file: "feature.yaml", token: "abc" });
  renderEditor(def, { rpc: [on(tracksResetRpc, (input) => (resets.push(input), { definition: definition() }))] });
  await screen.findByLabelText("Step name");
  type("Step name", "Mine");
  await pick("More track actions", "Reset to template");
  assert.ok(screen.queryByText(/unsaved changes/), "asks first");
  fireEvent.click(screen.getByLabelText("Keep editing"));
  assert.equal(resets.length, 0);
  assert.equal(valueOf("Step name"), "Mine");
  await pick("More track actions", "Reset to template");
  fireEvent.click(screen.getByLabelText("Discard and reset"));
  await waitFor(() => assert.equal(resets.length, 1));
});

test("Reset to template's stranded tasks can move to the template's steps, which come from the server's template list", async () => {
  const mine: TrackDraft = { ...FEATURE, steps: [...FEATURE.steps, { id: "extra", name: "Extra", exit: "human", agent: false }] };
  const template = { id: "feature", name: "Feature", description: "", workspace: "worktree" as const, steps: [{ id: "backlog", name: "Backlog", agent: false }, { id: "shipped-only", name: "Shipped only", agent: false }, { id: "done", name: "Done", agent: false }] };
  renderEditor(definition(mine, { source: "customized", file: "feature.yaml", token: "abc", taskCounts: { extra: 1 } }), {
    rpc: [on(tracksResetRpc, () => ({ stranded: [{ stepId: "extra", count: 1 }] })), on(tracksListRpc, () => ({ tracks: BUILTIN_TRACKS, errors: [], templates: [template] }))],
  });
  await screen.findByLabelText("More track actions");
  await pick("More track actions", "Reset to template");
  assert.ok(await screen.findByText(/extra: 1 task → move to/));
  assert.ok(screen.getByLabelText("extra → Shipped only"));
  assert.ok(!screen.queryByLabelText("extra → Extra"), "the track's own steps go with the reset");
});

test("the top bar says which template the track is based on", async () => {
  renderEditor(definition({ ...FEATURE, id: "docs", name: "Docs", template: "feature" }, { source: "customized", file: "docs.yaml", token: "abc" }));
  assert.ok(await screen.findByText("New worktree · based on Feature · Yours"));
  // Only a file with its template's id can go back to the template whole; deleting docs.yaml would delete the track.
  fireEvent.click(screen.getByLabelText("More track actions"));
  assert.ok(await screen.findByRole("menuitem", { name: "Open file" }));
  assert.ok(!screen.queryByRole("menuitem", { name: "Reset to template" }));
});

test("a track based on no template says nothing about one", async () => {
  const own: TrackDraft = { id: "docs", name: "Docs", description: "", workspace: "worktree", steps: [{ id: "draft", name: "Draft", exit: "auto", agent: true, prompt: "Mine" }], done: [{ kind: "archive-workspace" }] };
  renderEditor(definition(own, { source: "file", file: "docs.yaml", token: "abc" }));
  assert.ok(await screen.findByText("New worktree · Yours"));
});

test("track settings no longer have a Clean up the workspace checkbox", async () => {
  renderEditor();
  await openSettings();
  assert.ok(await screen.findByLabelText("Track name"));
  assert.ok(!screen.queryByText("Clean up the workspace"));
});

// --- New track ---

const DOCS_DRAFT: TrackDraft = { id: "docs", name: "Docs", key: "DOCS", description: "", workspace: "worktree", steps: [{ id: "work", name: "Work", agent: false, exit: "human" }], done: [{ kind: "archive-workspace" }] };
const fresh = (draft: TrackDraft = DOCS_DRAFT): Definition => ({ draft, source: "file", file: null, token: "none", fileError: null, template: null, templatePrompts: {}, templateHooks: {}, lastTaskNumber: null, taskCounts: {}, runningAgents: 0 });

/** Opens New track from the switcher, types the name and picks a starting point. */
async function startNewTrack(name: string, from: string) {
  await screen.findByLabelText("Step Done");
  await pick("Switch track", "New track");
  type("New track name", name);
  fireEvent.click(screen.getByLabelText(from));
  fireEvent.click(screen.getByLabelText("Create draft"));
  await screen.findByText(/New, not saved/);
  // The draft arrives outside act; flush effects so Pressables hold the new handlers.
  await act(async () => {});
}

test("New track → Blank opens an unsaved draft: Backlog → Work → Done, with its id and key", async () => {
  const asked: unknown[] = [];
  renderEditor(definition(), { rpc: [on(tracksNewRpc, (input) => (asked.push(input), { definition: fresh(), dir: "/tracks" }))] });
  await startNewTrack("Docs", "Blank");
  assert.ok(await screen.findByLabelText("Step Work"));
  assert.deepEqual(asked, [{ name: "Docs", from: { kind: "blank" } }]);
  assert.ok(!disabled("Save"), "a new track can be saved as it is");
  await openSettings();
  assert.ok(screen.queryByText("docs (fixed once saved)"));
  assert.equal(valueOf("Key prefix"), "DOCS");
});

test("renaming a new draft re-derives its id, and its key until you edit the key", async () => {
  renderEditor(definition(), { rpc: [on(tracksNewRpc, () => ({ definition: fresh(), dir: "/tracks" }))] });
  await startNewTrack("Docs", "Blank");
  await openSettings();
  type("Track name", "Release notes");
  assert.ok(screen.queryByText("release-notes (fixed once saved)"));
  assert.equal(valueOf("Key prefix"), "RELEASENOT");
  type("Key prefix", "REL");
  type("Track name", "Release");
  assert.ok(screen.queryByText("release (fixed once saved)"));
  assert.equal(valueOf("Key prefix"), "REL");
  type("Track name", "Feature");
  assert.ok(screen.queryByText("feature-2 (fixed once saved)"), "a blank track never takes a template's id");
});

test("the switcher lists an unsaved new track under its name as you type", async () => {
  renderEditor(definition(), { rpc: [on(tracksNewRpc, () => ({ definition: fresh(), dir: "/tracks" }))] });
  await startNewTrack("Docs", "Blank");
  await openSettings();
  type("Track name", "Release notes");
  closeDialog();
  fireEvent.click(screen.getByLabelText("Switch track"));
  assert.ok(await screen.findByRole("menuitem", { name: "Release notes · new, not saved" }));
  assert.ok(!screen.queryByRole("menuitem", { name: "Docs · new, not saved" }));
});

test("saving a new track creates it, then opens it as a saved track", async () => {
  const saved: { token: string; create: boolean; draft: TrackDraft }[] = [];
  const created = { ...fresh(), source: "file" as const, file: "docs.yaml", token: "abc" };
  const { calls } = renderEditor(definition(), {
    rpc: [
      on(tracksNewRpc, () => ({ definition: fresh(), dir: "/tracks" })),
      on(tracksSaveRpc, (input) => (saved.push(input), { definition: created })),
      on(tracksGetRpc, ({ trackId }) => ({ definition: trackId === "docs" ? created : definition(), dir: "/tracks" })),
    ],
  });
  await startNewTrack("Docs", "Blank");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.equal(saved[0]!.token, "none");
  assert.equal(saved[0]!.create, true);
  assert.equal(saved[0]!.draft.id, "docs");
  assert.ok(await screen.findByText("New worktree · Yours"));
  assert.ok(!screen.queryByLabelText("Save"), "nothing left to save");
  await openSettings();
  assert.ok(await screen.findByText("/tracks/docs.yaml"));
  await waitFor(() => assert.ok(calls.filter((c) => c.method === "tracks.list").length >= 2, "the board refreshes"));
});

test("leaving an unsaved new track asks first, and discarding writes nothing", async () => {
  const { calls } = renderEditor(definition(), { rpc: [on(tracksNewRpc, () => ({ definition: fresh(), dir: "/tracks" }))] });
  await startNewTrack("Docs", "Blank");
  await screen.findByLabelText("Step Work");
  await pick("Switch track", "Bug fix");
  assert.ok(screen.queryByText(/unsaved changes/), "asks first");
  fireEvent.click(screen.getByLabelText("Discard and leave"));
  await waitFor(() => assert.ok(!screen.queryByLabelText("Step Work")));
  assert.ok(!calls.some((c) => c.method === "tracks.save"));
});

const BUGFIX_DRAFT: TrackDraft = { ...DOCS_DRAFT, id: "bugfix", name: "Bug fix", key: "BUG" };

test("an unsaved new track that took its template's id offers no Reset to template", async () => {
  const draft = definition({ ...FEATURE, template: "feature" }, { source: "customized", token: "none" });
  const tracks = BUILTIN_TRACKS.filter((t) => t.id !== "feature");
  renderEditor(definition(BUGFIX_DRAFT), {
    rpc: [on(tracksNewRpc, () => ({ definition: draft, dir: "/tracks" })), on(tracksListRpc, () => ({ tracks, errors: [], templates: TEMPLATES }))],
  });
  await startNewTrack("Feature", "Feature");
  assert.ok(!screen.queryByLabelText("More track actions"), "nothing to open, reset or delete yet");
  await openSettings();
  assert.ok(screen.queryByText("feature (fixed once saved)"));
});

test("the key prefix warns when another track uses it, and saving is still allowed", async () => {
  const docs = { ...BUILTIN_TRACKS[2]!, id: "notes", name: "Notes", key: "DOCS" };
  renderEditor(definition(), {
    rpc: [on(tracksNewRpc, () => ({ definition: fresh(), dir: "/tracks" })), on(tracksListRpc, () => ({ tracks: [...BUILTIN_TRACKS, docs], errors: [], templates: TEMPLATES }))],
  });
  await startNewTrack("Docs", "Blank");
  assert.ok(!disabled("Save"));
  await openSettings();
  assert.ok(await screen.findByText(/Notes also uses the key prefix DOCS/));
});

test("New track offers every template and a copy of each of your tracks", async () => {
  const asked: unknown[] = [];
  const spike = definition({ ...FEATURE, id: "spike", name: "Spike", key: "SPIKE", template: "feature" }, { source: "customized" });
  renderEditor(definition(), { rpc: [on(tracksNewRpc, (input) => (asked.push(input), { definition: spike, dir: "/tracks" }))] });
  await screen.findByLabelText("Step Done");
  await pick("Switch track", "New track");
  for (const t of TEMPLATES) assert.ok(screen.queryByLabelText(t.name), t.name);
  for (const t of TEMPLATES) assert.ok(screen.queryByText(t.description), `${t.name}'s description`);
  for (const t of BUILTIN_TRACKS) assert.ok(screen.queryByLabelText(`Copy of ${t.name}`), t.name);
  type("New track name", "Spike");
  fireEvent.click(screen.getByLabelText("Feature"));
  fireEvent.click(screen.getByLabelText("Create draft"));
  await waitFor(() => assert.equal(asked.length, 1));
  assert.deepEqual(asked[0], { name: "Spike", from: { kind: "template", templateId: "feature" } });
  assert.ok(await screen.findByText(/based on Feature · New, not saved/));
  await act(async () => {});

  await pick("Switch track", "New track");
  type("New track name", "Bugs 2");
  fireEvent.click(screen.getByLabelText("Copy of Bug fix"));
  fireEvent.click(screen.getByLabelText("Create draft"));
  await waitFor(() => assert.equal(asked.length, 2));
  assert.deepEqual(asked[1], { name: "Bugs 2", from: { kind: "copy", trackId: "bugfix" } });
});

test("saving a copy tells the server which track it copies", async () => {
  const saved: { copyOf?: string; create: boolean }[] = [];
  renderEditor(definition(), {
    rpc: [on(tracksNewRpc, () => ({ definition: fresh(), dir: "/tracks" })), on(tracksSaveRpc, (input) => (saved.push(input), { definition: { ...fresh(), file: "docs.yaml", token: "abc" } }))],
  });
  await startNewTrack("Docs", "Copy of Bug fix");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.equal(saved[0]!.copyOf, "bugfix");
});

// --- Delete track ---

const DOCS_VIEW = { id: "docs", name: "Docs", key: "DOCS", description: "", workspace: "worktree" as const, steps: [...BUILTIN_TRACKS[2]!.steps] };
const docsDefinition = (overrides: Partial<Definition> = {}) => ({ ...fresh(), file: "docs.yaml", token: "abc", taskCounts: { backlog: 2, work: 1 }, runningAgents: 1, ...overrides });

/** The editor on Docs, with `tracks` on the board. */
function renderDocs(tracks = [...BUILTIN_TRACKS, DOCS_VIEW], rpc: RpcFake[] = []) {
  return renderEditor(docsDefinition(), { rpc: [on(tracksListRpc, () => ({ tracks, errors: [], templates: TEMPLATES })), ...rpc] });
}
const openDelete = async () => {
  await screen.findByLabelText("More track actions");
  await pick("More track actions", "Delete track…");
};

test("Delete track says how many tasks move and agents stop, with Feature as the default target", async () => {
  renderDocs();
  await openDelete();
  assert.ok(screen.queryByText("3 tasks move to Feature, into the step with the same id or else Backlog. Done tasks stay Done."));
  assert.ok(screen.queryByText("1 running agent on them is stopped."));
  assert.equal((screen.getByRole("radio", { name: "Move to Feature" }) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-checked"), "true");
});

test("deleting sends the target you picked, then opens it", async () => {
  const deleted: unknown[] = [];
  const { calls } = renderDocs(undefined, [on(tracksDeleteRpc, (input) => (deleted.push(input), { deleted: { tasks: 3, agents: 1 } }))]);
  await openDelete();
  fireEvent.click(screen.getByLabelText("Move to Bug fix"));
  fireEvent.click(screen.getByLabelText("Delete Docs"));
  await waitFor(() => assert.equal(deleted.length, 1));
  assert.deepEqual(deleted[0], { trackId: "docs", token: "abc", targetTrackId: "bugfix" });
  await waitFor(() => assert.ok(calls.some((c) => c.method === "tracks.get" && (c.input as { trackId: string }).trackId === "bugfix")));
});

test("with Feature deleted, the delete target defaults to the first other track", async () => {
  renderDocs([...BUILTIN_TRACKS.filter((t) => t.id !== "feature"), DOCS_VIEW]);
  await openDelete();
  assert.ok(screen.queryByText(/3 tasks move to Bug fix/));
});

test("with unsaved edits, the delete says they're discarded", async () => {
  renderDocs();
  await screen.findByLabelText("Step name");
  type("Step name", "Work!");
  await openDelete();
  assert.ok(screen.queryByText(/unsaved changes are discarded/));
});

test("your only track offers no Delete track", async () => {
  renderDocs([DOCS_VIEW]);
  fireEvent.click(await screen.findByLabelText("More track actions"));
  assert.ok(await screen.findByRole("menuitem", { name: "Open file" }));
  assert.ok(!screen.queryByRole("menuitem", { name: "Delete track…" }));
});

// --- Done's actions (decision 57) ---

test("Done's run order starts with a fixed Snapshot that explains itself", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Done"));
  assert.deepEqual(actionRows(), ["Action 1: Archive the workspace"]);
  fireEvent.click(screen.getByLabelText("Snapshot"));
  assert.ok(screen.getByText("Snapshot. Always first. Worktree tracks only."));
  assert.ok(screen.getByText(/It's always first, and reopening a task needs it/));
  assert.ok(!screen.queryByLabelText("Remove Snapshot"));
  assert.ok(!screen.queryByLabelText("Move Snapshot down"));
});

test("actions are added from + Action, reordered and removed, and Save sends the list", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition(), { rpc: [saving(saved)] });
  fireEvent.click(await screen.findByLabelText("Step Done"));
  await pick("+ Action", "Archive the sessions");
  assert.deepEqual(actionRows(), ["Action 1: Archive the workspace", "Action 2: Archive the sessions"]);
  assert.ok(selected("Action 2: Archive the sessions"));
  assert.ok(await screen.findByText(/Done archives once/), "the order problem shows on the action");
  assert.ok(disabled("Save"));
  fireEvent.click(screen.getByLabelText("Action 1: Archive the workspace"));
  fireEvent.click(screen.getByLabelText("Remove Archive the workspace"));
  await pick("+ Action", "Delete the branch");
  fireEvent.click(screen.getByLabelText("Move Delete the branch up"));
  assert.deepEqual(actionRows(), ["Action 1: Delete the branch", "Action 2: Archive the sessions"]);
  assert.ok(screen.getByText(/Only once its PR has merged/));
  fireEvent.click(screen.getByText(/Delete the remote branch/));
  fireEvent.click(screen.getByLabelText("Action 2: Archive the sessions"));
  type("Name of action 2", "Close sessions");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0]!.done, [{ kind: "delete-branch", local: true, remote: false }, { kind: "archive-sessions", name: "Close sessions" }]);
});

test("+ Action offers what the track's workspace can use, and a main checkout has no Snapshot", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Done"));
  fireEvent.click(screen.getByLabelText("+ Action"));
  for (const kind of ["Archive the workspace", "Archive the sessions", "Delete the branch", "Agent", "Command"]) assert.ok(await screen.findByRole("menuitem", { name: kind }), kind);
  fireEvent.click(screen.getByLabelText("Close menu"));
  await openSettings();
  fireEvent.click(screen.getByText("Main checkout"));
  closeDialog();
  assert.deepEqual(actionRows(), ["Action 1: Archive the sessions"], "switching to the main checkout archives the sessions instead");
  assert.ok(!screen.queryByLabelText("Snapshot"));
  fireEvent.click(screen.getByLabelText("+ Action"));
  assert.ok(await screen.findByRole("menuitem", { name: "Command" }));
  assert.ok(!screen.queryByRole("menuitem", { name: "Archive the workspace" }));
  assert.ok(!screen.queryByRole("menuitem", { name: "Delete the branch" }));
  fireEvent.click(screen.getByLabelText("Close menu"));
  fireEvent.click(screen.getByLabelText("Action 1: Archive the sessions"));
  fireEvent.click(screen.getByLabelText("Remove Archive the sessions"));
  assert.ok(screen.getByText("No actions: Done runs nothing."), "a main checkout has no snapshot to take");
});

test("an agent action's body edits its prompt with the step prompt's checks; a command action's has its command and time limit", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition(), { rpc: [saving(saved)] });
  fireEvent.click(await screen.findByLabelText("Step Done"));
  await pick("+ Action", "Agent");
  fireEvent.click(screen.getByLabelText("Move Agent up"));
  type("Name of action 1", "Retro");
  type("Prompt for Retro", "Retro on {task.titel}");
  assert.ok(await screen.findByText(/done: Retro uses \{task\.titel\}, which isn't a placeholder \(line 1; did you mean \{task\.title\}\?\)/));
  assert.ok(disabled("Save"));
  type("Prompt for Retro", "Retro on {task.title}. Plan: {outcome.plan}");
  await pick("+ Action", "Command");
  fireEvent.click(screen.getByLabelText("Move Command up"));
  type("Command of action 2", "make notes");
  type("Time limit of action 2", "5");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0]!.done, [
    { kind: "agent", name: "Retro", prompt: "Retro on {task.title}. Plan: {outcome.plan}" },
    { kind: "command", command: "make notes", timeoutMinutes: 5 },
    { kind: "archive-workspace" },
  ]);
});

test("Done's run order shows each action's kind, name and badges, and the selected one's body", async () => {
  const done = [{ kind: "command" as const, name: "Notes", command: "make notes", timeoutMinutes: 5, optional: true as const }, { kind: "agent" as const, name: "Retro", prompt: "Write a retro" }];
  renderEditor(definition({ ...FEATURE, done }));
  fireEvent.click(await screen.findByLabelText("Step Done"));
  assert.deepEqual(actionRows(), ["Action 1: Notes", "Action 2: Retro"]);
  assert.ok(screen.getByText("optional"));
  assert.ok(screen.getByLabelText("Command of action 1"), "the first action is selected");
  fireEvent.click(screen.getByLabelText("Action 2: Retro"));
  assert.ok(screen.getByLabelText("Prompt for Retro"));
  assert.ok(!screen.queryByLabelText("Command of action 1"));
});

test("a selected Done action stays selected, with what you typed, when it moves", async () => {
  const done = [{ kind: "archive-sessions" as const }, { kind: "command" as const, command: "make notes", timeoutMinutes: 5 }];
  renderEditor(definition({ ...FEATURE, done }));
  fireEvent.click(await screen.findByLabelText("Step Done"));
  type("Name of action 1", "Tidy");
  fireEvent.click(screen.getByLabelText("Move Tidy down"));
  assert.deepEqual(actionRows(), ["Action 1: Command", "Action 2: Tidy"]);
  assert.ok(selected("Action 2: Tidy"));
  assert.equal(valueOf("Name of action 2"), "Tidy");
});

test("a Done script's optional, confirm and main checkout are sent on Save", async () => {
  const saved: TrackDraft[] = [];
  const done = [{ kind: "command" as const, command: "make notes", timeoutMinutes: 5 }];
  renderEditor(definition({ ...FEATURE, done }), { rpc: [saving(saved)] });
  fireEvent.click(await screen.findByLabelText("Step Done"));
  fireEvent.click(screen.getByText(/^Optional/));
  fireEvent.click(screen.getByText(/^Confirm/));
  fireEvent.click(screen.getByText(/^Runs in the main checkout/));
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0]!.done, [{ kind: "command", command: "make notes", timeoutMinutes: 5, optional: true, confirm: true, inProject: true }]);
});

// --- Agent settings ---

/** Paseo's models and modes for each provider, for the agent settings pickers. */
const sessionLists: RpcFake[] = [
  on(sessionModelsRpc, ({ provider = "claude" }) => ({
    provider,
    models: provider === "codex" ? [{ id: "gpt-a", label: "GPT A", thinking: [{ id: "low", label: "Low" }, { id: "high", label: "High" }], defaultThinkingId: "low" }, { id: "mini", label: "Mini", thinking: [], defaultThinkingId: null }] : [],
    defaultModelId: provider === "codex" ? "gpt-a" : null,
    error: null,
  })),
  on(sessionModesRpc, ({ provider = "claude" }) => ({ provider, modes: [{ id: "full", label: "Full access" }], defaultModeId: null, staleDefaultModeId: null, error: null })),
];

test("an agent step picks its own provider first, then that provider's model, mode and effort", async () => {
  const saved: { draft: TrackDraft }[] = [];
  renderEditor(definition(), { rpc: [...sessionLists, on(tracksSaveRpc, (input) => (saved.push(input), { definition: definition(input.draft) }))] });
  fireEvent.click(await screen.findByLabelText("Step Review"));
  // Without a provider the other three have nothing to offer: they don't open.
  fireEvent.click(await screen.findByLabelText("Agent model: Default model"));
  assert.ok(!screen.queryByRole("menuitem"));
  await pick("Agent provider: Default provider", "Codex");
  await pick("Agent model: Default model", "GPT A");
  await pick("Agent mode: Default mode", "Full access");
  await pick("Agent effort: Default effort", "High");
  assert.ok(screen.getByLabelText("Agent effort: High"));
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0]!.draft.steps.find((c) => c.id === "review")!.agentSettings, { provider: "codex", model: "gpt-a", mode: "full", effort: "high" });
});

test("the provider choices follow Paseo's list, and a file-written provider outside it shows as not available", async () => {
  const steps = FEATURE.steps.map((c) => (c.id === "review" ? { ...c, agentSettings: { provider: "gemini" } } : c));
  const opencode = { id: "opencode", label: "OpenCode", status: "ready" as const, defaultMode: null };
  renderEditor(definition({ ...FEATURE, steps }), { rpc: [...sessionLists, on(sessionProvidersRpc, () => ({ providers: [opencode], error: null }))] });
  fireEvent.click(await screen.findByLabelText("Step Review"));
  fireEvent.click(await screen.findByLabelText("Agent provider: gemini (not available)"));
  assert.ok(await screen.findByRole("menuitem", { name: "OpenCode" }));
  assert.ok(!screen.queryByRole("menuitem", { name: "Codex" }));
});

test("a provider list that can't be read shows the error", async () => {
  renderEditor(definition(), { rpc: [...sessionLists, on(sessionProvidersRpc, () => ({ providers: [], error: "daemon too old" }))] });
  fireEvent.click(await screen.findByLabelText("Step Review"));
  assert.ok(await screen.findByText("Couldn't list Paseo's providers: daemon too old"));
  assert.ok(screen.getByLabelText("Agent provider: Default provider"));
});

test("a Done agent action sets its own agent settings", async () => {
  const saved: { draft: TrackDraft }[] = [];
  const def = definition({ ...FEATURE, done: [{ kind: "agent", name: "Retro", prompt: "Write a retro" }] });
  renderEditor(def, { rpc: [...sessionLists, on(tracksSaveRpc, (input) => (saved.push(input), { definition: definition(input.draft) }))] });
  fireEvent.click(await screen.findByLabelText("Step Done"));
  await pick("Agent provider: Default provider", "Codex");
  await pick("Agent model: Default model", "Mini");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0]!.draft.done, [{ kind: "agent", name: "Retro", prompt: "Write a retro", agentSettings: { provider: "codex", model: "mini" } }]);
});

test("a selected hook agent sets its own agent settings first in the parameters panel", async () => {
  const saved: { draft: TrackDraft }[] = [];
  const steps = FEATURE.steps.map((c) => (c.id === "test" ? { ...c, name: "Tests & QA", before: [{ kind: "agent" as const, name: "QA", prompt: "Check it" }] } : c));
  renderEditor(definition({ ...FEATURE, steps }), { rpc: [...sessionLists, on(tracksSaveRpc, (input) => (saved.push(input), { definition: definition(input.draft) }))] });
  fireEvent.click(await screen.findByLabelText("Step Tests & QA"));
  fireEvent.click(screen.getByLabelText("Hook 1: QA"));
  await pick("QA agent provider: Default provider", "Codex");
  await pick("QA agent model: Default model", "Mini");
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.deepEqual(saved[0]!.draft.steps.find((c) => c.id === "test")!.before, [{ kind: "agent", name: "QA", prompt: "Check it", agentSettings: { provider: "codex", model: "mini" } }]);
});
test("Merges PRs on its own, in Track settings, offers Merge in Runs; a merge step routes done and issues; turning it off is a Track settings problem", async () => {
  renderEditor();
  fireEvent.click(await screen.findByLabelText("Step Review"));
  fireEvent.click(screen.getByLabelText("Runs: Agent"));
  assert.ok(await screen.findByRole("menuitem", { name: "Script" }));
  assert.ok(!screen.queryByRole("menuitem", { name: "Merge" }), "no Merge while the track doesn't merge on its own");
  fireEvent.keyDown(screen.getByRole("menuitem", { name: "Script" }), { key: "Escape" });
  await openSettings();
  fireEvent.click(screen.getByRole("switch", { name: "Merges PRs on its own" }));
  closeDialog();
  await pick("Runs: Agent", "Merge");
  assert.ok(screen.getByText("⇄ merges the PR"), "the flow card marks it");
  assert.ok(screen.getByText(/Multitrack merges the task's PR here/));
  assert.ok(selected("Merge"), "the run order's own row is the merge");
  assert.ok(screen.getByText("found blockers"), "a merge step routes issues");
  assert.ok(!screen.queryByText("needs your answer"), "a merge step ends done or issues");
  assert.ok(!screen.queryByLabelText("Prompt for Review") && !screen.queryByLabelText(/^Session/) && !screen.queryByLabelText(/^Request changes/));
  assert.ok(screen.getAllByText(/review: a merge step needs an issues route/).length > 0);
  await openSettings();
  fireEvent.click(screen.getByRole("switch", { name: "Merges PRs on its own" }));
  assert.ok(screen.getAllByText(/"review" is a merge step, which needs the track to merge PRs on its own/).length > 0);
});

test("Track settings says whose PRs a track that merges on its own merges: its author list", async () => {
  renderEditor(definition({ ...FEATURE, merges: { authors: ["app/dependabot"] } }));
  await openSettings();
  assert.ok(screen.getByText("Merges only PRs by app/dependabot."));
});

test("Track settings says a track without an author list merges anyone's PRs, once it merges on its own", async () => {
  renderEditor();
  await openSettings();
  assert.ok(!screen.queryByText(/Merges any PR/), "nothing while it doesn't merge");
  fireEvent.click(screen.getByRole("switch", { name: "Merges PRs on its own" }));
  assert.ok(screen.getByText("Merges any PR a task on this track holds. List authors in the YAML to limit it."));
});

test("Track settings always explains what merging on its own does, on or off", async () => {
  renderEditor();
  await openSettings();
  assert.ok(screen.getByText(/Merge steps merge the task's PR with nobody looking once its checks pass/));
});

test("a save that turns on merging on its own asks first, even with no stranded tasks", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition(), { rpc: [saving(saved)] });
  await openSettings();
  fireEvent.click(screen.getByRole("switch", { name: "Merges PRs on its own" }));
  closeDialog();
  fireEvent.click(screen.getByLabelText("Save"));
  assert.ok(await screen.findByText(/This save turns on merging PRs on its own/));
  assert.ok(!screen.queryByText(/Where should they go/));
  assert.equal(saved.length, 0);
  fireEvent.click(screen.getByLabelText("Turn on merging and save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.equal(saved[0]!.merges, true);
});

test("the first save of a new track that merges on its own asks first, even when its template merges", async () => {
  const saved: { draft: TrackDraft }[] = [];
  renderEditor(definition(), {
    rpc: [on(tracksNewRpc, () => ({ definition: fresh({ ...DOCS_DRAFT, merges: true }), dir: "/tracks" })), on(tracksSaveRpc, (input) => (saved.push(input), { definition: { ...fresh(), file: "docs.yaml", token: "abc" } }))],
  });
  await startNewTrack("Docs", "Blank");
  fireEvent.click(screen.getByLabelText("Save"));
  assert.ok(await screen.findByText(/This save turns on merging PRs on its own/));
  assert.equal(saved.length, 0);
  fireEvent.click(screen.getByLabelText("Turn on merging and save"));
  await waitFor(() => assert.equal(saved.length, 1));
  assert.equal(saved[0]!.draft.merges, true);
});

test("a save of a track that already merges on its own doesn't ask", async () => {
  const saved: TrackDraft[] = [];
  renderEditor(definition({ ...FEATURE, merges: true }), { rpc: [saving(saved)] });
  await openSettings();
  type("Track description", "Changed");
  closeDialog();
  fireEvent.click(screen.getByLabelText("Save"));
  await waitFor(() => assert.equal(saved.length, 1));
});
