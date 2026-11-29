import { test } from "node:test";
import assert from "node:assert/strict";
import { trackDraftSchema } from "../shared/track-schema.ts";
import {
  addStep,
  blankDraft,
  addDoneAction,
  addableDoneActions,
  checkDraft,
  draftOf,
  keyFromName,
  keyRenameNotice,
  moveStep,
  newTrackId,
  moveDoneAction,
  removeStep,
  removeDoneAction,
  resetPrompt,
  setStepField,
  setDoneAction,
  setPrompt,
  setKind,
  setMerges,
  fileStep,
  setWorkspace,
  strandedSteps,
  sameDraft,
  STARTER_PROMPT,
  problemPlace,
  addableHooks,
  resetHookPrompt,
  addHook,
  moveHook,
  removeHook,
  setHook,
  setHookPrompt,
  fileHooks,
  withRowIds,
  withoutRowIds,
  type DraftStep,
  type TrackDraft,
} from "../shared/track-draft.ts";
import type { DoneAction } from "../shared/done-actions.ts";
import type { TrackProblem } from "../shared/track-schema.ts";
import { BUILTIN_PROMPTED_TRACKS as BUILTIN_TRACKS_PROMPTED } from "./fixtures/templates.ts";

const quick: TrackDraft = {
  id: "quick",
  name: "Quick fix",
  key: "QUICK",
  description: "Small change.",
  workspace: "worktree",
  steps: [{ id: "build", name: "Build", agent: true, exit: "approve", prompt: "Make this change. {outcome.plan}", inherited: true }],
  done: [{ kind: "archive-workspace" }],
};
const BUILTIN_PROMPTS = { build: "Make this change. {outcome.plan}" };

test("checkDraft treats an inherited prompt's problems as warnings and your own as errors", () => {
  const inherited = checkDraft(quick, BUILTIN_PROMPTS);
  assert.ok(inherited.track);
  assert.deepEqual(inherited.problems.map((p) => p.severity), ["warning"]);
  const own = checkDraft(setPrompt(quick, "build", "Mine: {outcome.plan}"), BUILTIN_PROMPTS);
  assert.equal(own.track, null);
  assert.deepEqual(own.problems.map((p) => [p.stepId, p.field, p.severity]), [["build", "prompt", "error"]]);
});

test("an empty prompt on an agent step is an error that says so", () => {
  const { problems } = checkDraft(setPrompt(quick, "build", ""), BUILTIN_PROMPTS);
  assert.deepEqual(problems.map((p) => [p.stepId, p.field]), [["build", "prompt"]]);
  assert.match(problems[0]!.message, /an agent step needs a prompt/);
});

test("editing a prompt makes it yours; resetting it inherits the built-in's again", () => {
  const edited = setPrompt(quick, "build", "Mine");
  assert.deepEqual(edited.steps[0], { id: "build", name: "Build", agent: true, exit: "approve", prompt: "Mine" });
  assert.deepEqual(resetPrompt(edited, "build", BUILTIN_PROMPTS.build).steps[0], quick.steps[0]);
});

test("turning an agent step into a human step drops its prompt and session; a human step turned into an agent inherits the template's prompt", () => {
  const human = setKind({ ...quick, steps: [{ ...quick.steps[0]!, continues: "x" }] }, "build", "human");
  assert.deepEqual(withoutRowIds(human).steps[0], { id: "build", name: "Build", agent: false, exit: "human" });
  const fresh = addStep(quick, 1, "Check", "human");
  assert.deepEqual(setKind(fresh, "check", "agent", "Check it").steps[1], { id: "check", name: "Check", agent: true, exit: "auto", prompt: "Check it", inherited: true });
  assert.deepEqual(setKind(fresh, "check", "agent").steps[1], { id: "check", name: "Check", agent: true, exit: "auto", prompt: STARTER_PROMPT });
});

test("switching a step's kind back before Save restores what the other kind dropped, which never goes on the wire", () => {
  const tuned: TrackDraft = { ...quick, steps: [{ ...quick.steps[0]!, prompt: "Mine", inherited: false, continues: "x", agentSettings: { provider: "codex" } }] };
  const script = setStepField(setKind(tuned, "build", "script"), "build", { script: { command: "npm test" } });
  const back = setKind(script, "build", "agent", BUILTIN_PROMPTS.build);
  assert.deepEqual(withoutRowIds(back).steps[0], tuned.steps[0]);
  assert.deepEqual(setKind(setKind(back, "build", "human"), "build", "script").steps[0]!.script, { command: "npm test" });
});

test("an agent step switched to a merge step and back before Save has its prompt and agent settings again", () => {
  const tuned: TrackDraft = { ...quick, steps: [{ ...quick.steps[0]!, prompt: "Mine", inherited: false, agentSettings: { provider: "codex" } }] };
  const merge = setKind(tuned, "build", "merge");
  assert.equal(merge.steps[0]!.merge, true);
  const back = setKind(merge, "build", "agent", BUILTIN_PROMPTS.build);
  assert.deepEqual([back.steps[0]!.prompt, back.steps[0]!.agentSettings], ["Mine", { provider: "codex" }]);
});

test("a script step switched to a human step and back keeps its optional and its routes", () => {
  const runTests: DraftStep = { id: "run-tests", name: "Run tests", agent: false, optional: true, script: { command: "{commands.test}" }, routes: { issues: "build" } };
  const draft: TrackDraft = { ...quick, steps: [quick.steps[0]!, runTests] };
  assert.deepEqual(withoutRowIds(setKind(setKind(draft, "run-tests", "human"), "run-tests", "script")).steps[1], runTests);
  const agent = setKind(setKind(setKind(quick, "build", "script"), "build", "human"), "build", "agent");
  assert.deepEqual(withoutRowIds(agent).steps[0], quick.steps[0], "an agent step's exit comes back too");
});

test("what a human step clears stays cleared when it switches back", () => {
  const hooked = setStepField(quick, "build", { optional: true, before: [{ kind: "script", name: "a", command: "a" }] });
  const unticked = setStepField(setKind(hooked, "build", "human"), "build", { optional: undefined });
  assert.equal(setKind(unticked, "build", "agent").steps[0]!.optional, undefined);
  const script = setStepField(setKind(quick, "build", "script"), "build", { routes: { done: "review", issues: "build" } });
  const next = setStepField(setKind(script, "build", "human"), "build", { routes: undefined });
  assert.deepEqual(setKind(next, "build", "script").steps[0]!.routes, { issues: "build" });
});

test("changing the key prefix warns with the count and an example key", () => {
  assert.equal(keyRenameNotice("FEAT", "FT", 3, 12), "3 cards will be renamed FEAT-12 → FT-12");
  assert.equal(keyRenameNotice("FEAT", "FT", 1, 7), "1 card will be renamed FEAT-7 → FT-7");
  assert.equal(keyRenameNotice("FEAT", "FEAT", 3, 12), null);
  assert.equal(keyRenameNotice("FEAT", "FT", 0, null), null);
});

test("a new step's id comes from its name, made unique, and renaming keeps it", () => {
  const one = addStep(quick, 1, "Security review", "agent");
  const two = addStep(one, 2, "Security review", "human");
  assert.deepEqual(two.steps.map((c) => c.id), ["build", "security-review", "security-review-2"]);
  assert.deepEqual(two.steps[1], { id: "security-review", name: "Security review", agent: true, exit: "auto", prompt: STARTER_PROMPT });
  assert.deepEqual(two.steps[2], { id: "security-review-2", name: "Security review", agent: false, exit: "human" });
  assert.equal(setStepField(two, "security-review", { name: "Audit" }).steps[1]!.id, "security-review");
  assert.equal(addStep(quick, 0, "Done", "human").steps[0]!.id, "done-2");
  assert.equal(addStep(quick, 0, "1st pass!", "human").steps[0]!.id, "c-1st-pass");
  assert.equal(addStep(quick, 0, "", "human").steps[0]!.id, "step");
  assert.deepEqual(addStep(quick, 1, "Lint", "script").steps[1], { id: "lint", name: "Lint", agent: false, script: { command: "" } });
});

test("steps move left and right, but not past the ends", () => {
  const three = addStep(addStep(quick, 1, "B", "human"), 2, "C", "human");
  assert.deepEqual(moveStep(three, "c", -1).steps.map((c) => c.id), ["build", "c", "b"]);
  assert.deepEqual(moveStep(three, "build", -1).steps.map((c) => c.id), ["build", "b", "c"]);
  assert.deepEqual(moveStep(three, "c", 1).steps.map((c) => c.id), ["build", "b", "c"]);
});

test("removing a step leaves what pointed at it as problems to fix before saving", () => {
  const draft = addStep(quick, 1, "Check", "human");
  const pointing = setStepField(draft, "build", { routes: { issues: "check" } });
  const removed = removeStep(pointing, "check");
  assert.deepEqual(removed.steps.map((c) => c.id), ["build"]);
  assert.match(checkDraft(removed, BUILTIN_PROMPTS).problems.map((p) => p.message).join("\n"), /build: route issues → "check" isn't a step/);
});

test("stranded steps are the removed ones that still hold tasks", () => {
  assert.deepEqual(strandedSteps(quick, { backlog: 2, build: 1, polish: 3, gone: 0, done: 4 }), [{ stepId: "polish", count: 3 }]);
});

test("a track based on a template under another id: a problem in an inherited prompt is a warning", () => {
  const draft: TrackDraft = {
    id: "docs",
    name: "Docs",
    description: "",
    workspace: "worktree",
    template: "feature",
    steps: [{ id: "build", name: "Build", agent: true, exit: "auto", prompt: "Build {outcome.plan}", inherited: true }],
    done: [{ kind: "archive-workspace" }],
  };
  const { track, problems } = checkDraft(draft, { build: "Build {outcome.plan}" });
  assert.ok(track);
  assert.deepEqual(problems.map((p) => [p.stepId, p.severity]), [["build", "warning"]]);
});

const TEMPLATE_IDS = ["feature", "bugfix", "quick", "research"];

test("a new track's id comes from its name, made unique", () => {
  assert.equal(newTrackId("Docs", { taken: ["feature"], templateIds: TEMPLATE_IDS }), "docs");
  assert.equal(newTrackId("Docs", { taken: ["feature", "docs"], templateIds: TEMPLATE_IDS }), "docs-2");
  assert.equal(newTrackId("Docs", { taken: ["docs", "docs-2"], templateIds: TEMPLATE_IDS }), "docs-3");
  assert.equal(newTrackId("Release notes!", { taken: [], templateIds: TEMPLATE_IDS }), "release-notes");
});

test("a blank track or a copy never takes a template's id, even one no track has", () => {
  assert.equal(newTrackId("Feature", { taken: ["bugfix"], templateIds: TEMPLATE_IDS }), "feature-2");
  assert.equal(newTrackId("Research", { taken: [], templateIds: TEMPLATE_IDS }), "research-2");
});

test("a track from a template reuses the template's id while it's free", () => {
  assert.equal(newTrackId("Feature", { taken: ["bugfix"], templateIds: TEMPLATE_IDS, template: "feature" }), "feature");
  assert.equal(newTrackId("Spike", { taken: ["bugfix"], templateIds: TEMPLATE_IDS, template: "feature" }), "feature");
  assert.equal(newTrackId("Spike", { taken: ["feature"], templateIds: TEMPLATE_IDS, template: "feature" }), "spike");
});

test("a name without letters gets a fallback id", () => {
  assert.equal(newTrackId("", { taken: [], templateIds: TEMPLATE_IDS }), "track");
  assert.equal(newTrackId("!!!", { taken: ["track"], templateIds: TEMPLATE_IDS }), "track-2");
  assert.equal(newTrackId("2024 plans", { taken: [], templateIds: TEMPLATE_IDS }), "t-2024-plans");
});

test("a key prefix from the name: capitals and digits, starting with a letter, at most 10", () => {
  assert.equal(keyFromName("Docs"), "DOCS");
  assert.equal(keyFromName("Release notes"), "RELEASENOT");
  assert.equal(keyFromName("2nd pass"), "NDPASS");
  assert.equal(keyFromName("Ops v2"), "OPSV2");
  assert.equal(keyFromName("!!!"), "TASK");
});

test("a blank draft: a new worktree, cleanup at Done, one human Work step", () => {
  const draft = blankDraft("docs", "Docs", "DOCS");
  assert.deepEqual(draft, {
    id: "docs",
    name: "Docs",
    key: "DOCS",
    description: "",
    workspace: "worktree",
    steps: [{ id: "work", name: "Work", agent: false, exit: "human" }],
    done: [{ kind: "archive-workspace" }],
  });
  assert.ok(checkDraft(draft).track);
});

// --- Done's actions (decision 57) ---

const withDone = (done: DoneAction[]): TrackDraft => ({ ...quick, done });

test("a draft's Done actions are explicit: the default, or the track's own list", () => {
  const builtin = BUILTIN_TRACKS_PROMPTED.find((t) => t.id === "feature")!;
  assert.deepEqual(draftOf(builtin).done, [{ kind: "archive-workspace" }]);
  assert.deepEqual(draftOf(BUILTIN_TRACKS_PROMPTED.find((t) => t.id === "research")!).done, [{ kind: "archive-sessions" }]);
  assert.deepEqual(draftOf({ ...builtin, done: [{ kind: "command", command: "make", timeoutMinutes: 3 }] }).done, [{ kind: "command", command: "make", timeoutMinutes: 3 }]);
});

test("a second agent action gets a name of its own, so the list still saves", () => {
  let draft = withDone([]);
  draft = addDoneAction(draft, "agent");
  draft = addDoneAction(draft, "agent");
  draft = addDoneAction(draft, "agent");
  assert.deepEqual(draft.done.map((a) => a.name), [undefined, "Agent 2", "Agent 3"]);
  draft = { ...draft, done: draft.done.map((a) => (a.kind === "agent" ? { ...a, prompt: "Go" } : a)) };
  assert.deepEqual(checkDraft(draft, BUILTIN_PROMPTS).problems.filter((p) => p.stepId === "done"), []);
});

test("Done's actions are added at the end, reordered and removed", () => {
  let draft = withDone([{ kind: "archive-workspace" }]);
  draft = addDoneAction(draft, "agent");
  draft = addDoneAction(draft, "command");
  draft = withoutRowIds(addDoneAction(draft, "delete-branch"));
  assert.deepEqual(draft.done, [
    { kind: "archive-workspace" },
    { kind: "agent", prompt: "" },
    { kind: "command", command: "", timeoutMinutes: 15 },
    { kind: "delete-branch", local: true, remote: true },
  ]);
  draft = moveDoneAction(draft, 0, 1);
  draft = moveDoneAction(draft, 1, 1);
  assert.deepEqual(draft.done.map((a) => a.kind), ["agent", "command", "archive-workspace", "delete-branch"]);
  assert.equal(moveDoneAction(draft, 0, -1), draft, "not past the ends");
  assert.equal(moveDoneAction(draft, 3, 1), draft);
  draft = removeDoneAction(draft, 1);
  assert.deepEqual(draft.done.map((a) => a.kind), ["agent", "archive-workspace", "delete-branch"]);
  draft = setDoneAction(draft, 0, { name: "Retro", prompt: "Write a retro" });
  assert.deepEqual(draft.done[0], { kind: "agent", name: "Retro", prompt: "Write a retro" });
  draft = setDoneAction(draft, 0, { name: undefined });
  assert.deepEqual(draft.done[0], { kind: "agent", prompt: "Write a retro" });
});

test("switching a track to the main checkout turns Archive the workspace into Archive the sessions", () => {
  const main = setWorkspace(withDone([{ kind: "agent", prompt: "x" }, { kind: "archive-workspace", name: "Tidy" }]), "main");
  assert.equal(main.workspace, "main");
  assert.deepEqual(main.done, [{ kind: "agent", prompt: "x" }, { kind: "archive-sessions", name: "Tidy" }]);
  assert.deepEqual(setWorkspace(main, "worktree").done, main.done, "back again keeps the sessions-only archive");
});

test("the actions a track can add: a main checkout can't archive the workspace or delete a branch", () => {
  assert.deepEqual(addableDoneActions("worktree"), ["archive-workspace", "archive-sessions", "delete-branch", "agent", "command"]);
  assert.deepEqual(addableDoneActions("main"), ["archive-sessions", "agent", "command"]);
});

test("checkDraft places Done's problems on the offending action, and they block saving", () => {
  const { track, problems } = checkDraft(withDone([{ kind: "archive-workspace" }, { kind: "agent", name: "Retro", prompt: "Retro" }]), BUILTIN_PROMPTS);
  assert.equal(track, null);
  assert.deepEqual(problems.filter((p) => p.stepId === "done").map((p) => [p.field, p.severity]), [["before.1", "error"]]);
  const empty = checkDraft(withDone([{ kind: "command", command: "", timeoutMinutes: 15 }]), BUILTIN_PROMPTS);
  assert.deepEqual(empty.problems.filter((p) => p.stepId === "done").map((p) => p.field), ["before.0"]);
  assert.ok(checkDraft(withDone([{ kind: "agent", prompt: "Retro" }, { kind: "archive-workspace" }]), BUILTIN_PROMPTS).track);
});

test("a draft's Done actions survive the wire, prompts and commands included", () => {
  const draft = withDone([{ kind: "agent", name: "Retro", prompt: "Retro" }, { kind: "command", command: "make", timeoutMinutes: 5 }, { kind: "delete-branch", local: false, remote: true }]);
  assert.deepEqual(trackDraftSchema.parse(draft), draft);
});

test("a step's agent settings go when it becomes a human step or continues another step, and survive the round trip", () => {
  const tuned = setStepField(quick, "build", { agentSettings: { provider: "codex", model: "gpt-5" } });
  assert.deepEqual(tuned.steps[0]!.agentSettings, { provider: "codex", model: "gpt-5" });
  assert.equal(setKind(tuned, "build", "human").steps[0]!.agentSettings, undefined);
  assert.equal(setStepField(tuned, "build", { continues: "plan" }).steps[0]!.agentSettings, undefined);
  assert.deepEqual(trackDraftSchema.parse(tuned).steps[0]!.agentSettings, { provider: "codex", model: "gpt-5" });
});

// --- Row ids (FEAT-377): an id per hook and Done row that exists only in the editor ---

test("row ids number hook and Done rows by position, and the same draft gets the same ids", () => {
  const draft: TrackDraft = { ...quick, steps: [{ id: "test", name: "Test", agent: false, before: [{ kind: "script", name: "lint", command: "lint" }, { kind: "agent", name: "QA", prompt: "q" }] }], done: [{ kind: "archive-workspace" }, { kind: "agent", prompt: "x" }] };
  const ids = withRowIds(draft);
  const rows = (d: TrackDraft) => [...(d.steps[0]!.before ?? []), ...d.done].map((r) => r.rowId);
  assert.equal(new Set(rows(ids)).size, 4, "every row has its own id");
  assert.deepEqual(rows(withRowIds(draft)), rows(ids));
});

test("a draft with row ids is the same draft without them, and none reach the wire", () => {
  const ids = withRowIds(quick);
  assert.ok(ids.done[0]!.rowId);
  assert.ok(sameDraft(ids, quick));
  assert.ok(!sameDraft(ids, { ...quick, name: "Other" }));
  assert.deepEqual(withoutRowIds(ids), quick);
});

test("a Done row keeps its id when it moves, and an added row gets a new one", () => {
  const draft = addDoneAction(withRowIds(withDone([{ kind: "archive-workspace" }])), "agent");
  const [first, second] = draft.done.map((a) => a.rowId);
  assert.ok(second && second !== first);
  assert.deepEqual(moveDoneAction(draft, 0, 1).done.map((a) => a.rowId), [second, first]);
});

test("a Done script's optional, confirm and main checkout, and an agent's optional, survive the wire", () => {
  const draft = withDone([{ kind: "command", command: "make", timeoutMinutes: 5, optional: true, confirm: true, inProject: true }, { kind: "agent", prompt: "x", optional: true }]);
  assert.deepEqual(trackDraftSchema.parse(draft).done, draft.done);
});

// --- A step's hooks (FEAT-377) ---

const human: DraftStep = { id: "test", name: "Test", agent: false, exit: "human" };
const withHooks = (before: NonNullable<DraftStep["before"]>): TrackDraft => ({ ...quick, steps: [...quick.steps, { ...human, before }] });
const hookProblems = (draft: TrackDraft) => checkDraft(draft, BUILTIN_PROMPTS).problems.filter((p) => p.stepId === "test").map((p) => [p.field, p.severity, p.message]);

test("the live checks place a hook's empty prompt, duplicate name and bad placeholder on its row", () => {
  const draft = withHooks([
    { kind: "agent", name: "QA", prompt: "" },
    { kind: "agent", name: "QA", prompt: "Check {task.titel}" },
  ]);
  assert.deepEqual(hookProblems(draft), [
    ["before.0", "error", 'test: the before session "QA" needs a prompt'],
    ["before.1", "error", 'test: two before sessions are named "QA"'],
    ["before.1", "error", "test: prompt uses {task.titel}, which isn't a placeholder (line 1; did you mean {task.title}?)"],
  ]);
});

test("a second new agent hook is Agent 2, and a new script has 15 minutes and no flags", () => {
  let draft = addHook(withRowIds({ ...quick, steps: [...quick.steps, human] }), "test", { kind: "agent" });
  draft = addHook(draft, "test", { kind: "agent" });
  draft = addHook(draft, "test", { kind: "script" });
  assert.deepEqual(withoutRowIds(draft).steps[1]!.before, [
    { kind: "agent", name: "Agent", prompt: "" },
    { kind: "agent", name: "Agent 2", prompt: "" },
    { kind: "script", name: "", command: "", timeoutMinutes: 15 },
  ]);
  assert.equal(new Set(draft.steps[1]!.before!.map((h) => h.rowId)).size, 3);
});

test("hooks are edited, moved and removed by position, and their file entries follow", () => {
  let draft = withHooks([{ kind: "agent", name: "QA", prompt: "Check" }, { kind: "script", name: "lint", command: "lint" }]);
  draft = setHook(draft, "test", 1, { name: "Lint", timeoutMinutes: 5, confirm: true });
  draft = setHookPrompt(draft, "test", 0, "Check {task.title}");
  draft = moveHook(draft, "test", 0, 1);
  assert.deepEqual(fileHooks(draft.steps[1]!), [
    { script: "lint", name: "Lint", minutes: 5, confirm: true },
    { agent: "QA", prompt: "Check {task.title}" },
  ]);
  draft = removeHook(draft, "test", 0);
  assert.deepEqual(fileHooks(draft.steps[1]!), [{ agent: "QA", prompt: "Check {task.title}" }]);
  assert.equal(fileHooks(removeHook(draft, "test", 0).steps[1]!), undefined, "no hooks and no template: nothing to write");
});

test("an unnamed script is written without a name", () => {
  assert.deepEqual(fileHooks({ ...human, before: [{ kind: "script", name: "", command: "make" }, { kind: "script", name: "make", command: "make", inProject: true, optional: true }] }), [
    { script: "make" },
    { script: "make", optional: true, in: "project" },
  ]);
});

// --- Inherited hook prompts (ADR 0001) ---

const DEPLOY_PLAN = { kind: "agent" as const, name: "Deploy plan", prompt: "Plan {prompts.deploy}", optional: true as const };
const DEPLOY_SCRIPT = { kind: "script" as const, name: "Deploy", command: "{commands.deploy}", optional: true as const };
const TEMPLATE_HOOKS = { ship: [DEPLOY_PLAN, DEPLOY_SCRIPT] };
const shipping = (before: NonNullable<DraftStep["before"]>): TrackDraft => ({ ...quick, steps: [...quick.steps, { id: "ship", name: "Ship", agent: false, exit: "human", before }] });

test("renaming an inherited hook agent keeps its text as your own prompt", () => {
  const draft = setHook(shipping([{ ...DEPLOY_PLAN, inherited: true }, DEPLOY_SCRIPT]), "ship", 0, { name: "Plan the deploy" });
  assert.deepEqual(draft.steps[1]!.before![0], { kind: "agent", name: "Plan the deploy", prompt: "Plan {prompts.deploy}", optional: true });
  assert.deepEqual(resetHookPrompt(setHookPrompt(draft, "ship", 0, "Mine"), "ship", 0, "Plan {prompts.deploy}").steps[1]!.before![0], { kind: "agent", name: "Plan the deploy", prompt: "Plan {prompts.deploy}", optional: true, inherited: true });
});

test("a template hook you removed can be added back, inherited again, in the template's place", () => {
  const removed = removeHook(shipping([{ ...DEPLOY_PLAN, inherited: true }, DEPLOY_SCRIPT]), "ship", 0);
  assert.deepEqual(addableHooks(removed.steps[1]!, TEMPLATE_HOOKS.ship).map((h) => h.name), ["Deploy plan"]);
  const back = withoutRowIds(addHook(removed, "ship", { kind: "template", name: "Deploy plan" }, TEMPLATE_HOOKS.ship));
  assert.deepEqual(back.steps[1]!.before, [{ ...DEPLOY_PLAN, inherited: true }, DEPLOY_SCRIPT]);
  assert.equal(fileHooks(back.steps[1]!, TEMPLATE_HOOKS.ship), undefined, "the step follows the template's hooks again");
  assert.deepEqual(addableHooks(back.steps[1]!, TEMPLATE_HOOKS.ship), []);
});

test("the live checks resolve an inherited hook prompt from the template, and its problem is a warning", () => {
  const broken = { ship: [{ ...DEPLOY_PLAN, prompt: "Plan {task.titel}" }, DEPLOY_SCRIPT] };
  const { track, problems } = checkDraft(shipping([{ ...DEPLOY_PLAN, prompt: "Plan {task.titel}", inherited: true }, DEPLOY_SCRIPT]), BUILTIN_PROMPTS, broken);
  assert.ok(track);
  assert.deepEqual(problems.filter((p) => p.stepId === "ship").map((p) => [p.field, p.severity]), [["before.0", "warning"]]);
});

// --- The optional control (FEAT-377) ---

test("removing a human step's last hook drops optional; an agent step keeps it", () => {
  const draft: TrackDraft = { ...quick, steps: [{ ...quick.steps[0]!, optional: true, before: [{ kind: "script", name: "a", command: "a" }] }, { ...human, optional: true, before: [{ kind: "script", name: "a", command: "a" }, { kind: "script", name: "b", command: "b" }] }] };
  assert.equal(removeHook(draft, "test", 0).steps[1]!.optional, true, "a hook is left");
  assert.equal(removeHook(removeHook(draft, "test", 0), "test", 0).steps[1]!.optional, undefined);
  assert.equal(removeHook(draft, "build", 0).steps[0]!.optional, true);
});

test("removing an optional script step's last hook keeps optional, which is its command's", () => {
  const draft = withHooks([{ kind: "script", name: "a", command: "a" }]);
  const script: TrackDraft = { ...draft, steps: [draft.steps[0]!, { id: "test", name: "Test", agent: false, script: { command: "{commands.test}" }, optional: true, before: draft.steps[1]!.before! }] };
  assert.equal(removeHook(script, "test", 0).steps[1]!.optional, true);
});

test("an optional agent step turned into a human step without hooks stops being optional", () => {
  const optional = setStepField(quick, "build", { optional: true });
  assert.equal(setKind(optional, "build", "human").steps[0]!.optional, undefined);
  const hooked = setStepField(optional, "build", { before: [{ kind: "script", name: "a", command: "a" }] });
  assert.equal(setKind(hooked, "build", "human").steps[0]!.optional, true);
});

// --- Where a problem belongs (FEAT-377) ---

test("a problem's place: its step, its hook or Done row, else Track settings", () => {
  const draft: TrackDraft = { ...withHooks([{ kind: "script", name: "Lint", command: "lint" }]), done: [{ kind: "agent", name: "Retro", prompt: "r" }] };
  const place = (p: Partial<TrackProblem>) => problemPlace({ message: "x", severity: "error", ...p }, draft);
  assert.deepEqual(place({ stepId: "build", field: "routes" }), { kind: "step", stepId: "build", label: "Build" });
  assert.deepEqual(place({ stepId: "build", field: "optional" }), { kind: "step", stepId: "build", label: "Build" });
  assert.deepEqual(place({ stepId: "test", field: "before.0.minutes" }), { kind: "hook", stepId: "test", index: 0, label: "Test · hook Lint" });
  assert.deepEqual(place({ stepId: "done", field: "before.0" }), { kind: "done", index: 0, label: "Done · Retro" });
  assert.deepEqual(place({ stepId: "done", field: "after" }), { kind: "done", label: "Done" });
  assert.deepEqual(place({ field: "id" }), { kind: "settings", label: "Track settings" });
  assert.deepEqual(place({ stepId: "gone", field: "routes" }), { kind: "settings", label: "Track settings" }, "a step the draft no longer has");
  assert.deepEqual(place({ stepId: "test", field: "deploy" }), { kind: "settings", label: "Track settings" }, "no control owns an old deploy key");
});

// --- A new agent step's starter prompt (FEAT-377) ---

test("a new agent step starts with a prompt of its own that names the task and checks clean", () => {
  const draft = addStep(quick, 1, "Security review", "agent");
  const step = draft.steps[1]!;
  assert.equal(step.prompt, STARTER_PROMPT);
  assert.equal(step.inherited, undefined);
  assert.match(STARTER_PROMPT, /\{task\.key\}.*\{task\.title\}/);
  assert.deepEqual(checkDraft(draft, BUILTIN_PROMPTS).problems.filter((p) => p.stepId === step.id), []);
  assert.equal(setKind(setKind(draft, step.id, "human"), step.id, "agent").steps[1]!.prompt, STARTER_PROMPT, "an agent step without a template prompt starts from it too");
});

test("a step turned into a script keeps its routes and hooks and drops its prompt, exit, session and agent settings; back to a human step it keeps only done's route", () => {
  const hooked: TrackDraft = { ...quick, steps: [{ ...quick.steps[0]!, routes: { issues: "review", done: "review" }, agentSettings: { provider: "claude" }, before: [{ kind: "script", name: "Lint", command: "npm run lint" }] }, ...quick.steps.slice(1)] };
  const script = setKind(hooked, "build", "script");
  assert.deepEqual(withoutRowIds(script).steps[0], { id: "build", name: "Build", agent: false, script: { command: "" }, routes: { issues: "review", done: "review" }, before: [{ kind: "script", name: "Lint", command: "npm run lint" }] });
  const human = setKind(setStepField(script, "build", { script: { command: "npm test", timeoutMinutes: 20 } }), "build", "human");
  assert.deepEqual(withoutRowIds(human).steps[0], { id: "build", name: "Build", agent: false, exit: "human", routes: { done: "review" }, before: [{ kind: "script", name: "Lint", command: "npm run lint" }] });
  assert.deepEqual(withoutRowIds(setKind(script, "build", "agent")).steps[0], hooked.steps[0], "back to an agent it has its prompt and agent settings again");
  assert.equal(setKind(script, "build", "agent").steps[0]!.script, undefined);
});

test("a script step's file entry is script: and minutes:, never an exit, even on a template's agent step", () => {
  const step: DraftStep = { id: "build", name: "Tests", agent: false, script: { command: "npm test", timeoutMinutes: 20 }, optional: true, routes: { issues: "done" } };
  assert.deepEqual(fileStep(step, BUILTIN_PROMPTS.build), { id: "build", name: "Tests", optional: true, routes: { issues: "done" }, script: "npm test", minutes: 20 });
  const { track, problems } = checkDraft({ ...quick, steps: [step] }, BUILTIN_PROMPTS);
  assert.deepEqual(problems.filter((p) => p.severity === "error"), []);
  const tests = track!.steps.find((c) => c.id === "build")!;
  assert.deepEqual([tests.script, tests.prompt], [{ command: "npm test", timeoutMinutes: 20 }, undefined]);
});

// Merge steps (FEAT-430)
test("a step turned into a merge step drops its prompt, exit, session, script, hooks and optional, keeping its routes; out of it, it's no merge step", () => {
  const hooked: TrackDraft = { ...quick, steps: [{ ...quick.steps[0]!, routes: { issues: "review" }, optional: true, agentSettings: { provider: "claude" }, before: [{ kind: "script", name: "Lint", command: "npm run lint" }] }, ...quick.steps.slice(1)] };
  const merge = setKind(setMerges(hooked, true), "build", "merge");
  // What it dropped waits in `dropped` until Save, for a switch back.
  const shown = ({ dropped: _, ...step }: DraftStep) => step;
  assert.deepEqual(shown(merge.steps[0]!), { id: "build", name: "Build", agent: false, merge: true, routes: { issues: "review" } });
  assert.equal(setKind(merge, "build", "script").steps[0]!.merge, undefined);
  assert.deepEqual(shown(setKind(merge, "build", "human").steps[0]!), { id: "build", name: "Build", agent: false, exit: "human" });
  assert.deepEqual(fileStep(merge.steps[0]!, "Build it"), { id: "build", name: "Build", merge: true, routes: { issues: "review" } });
});

test("Merges PRs on its own is a track setting; turning it off with a merge step left is a Track settings problem", () => {
  const on = setMerges(quick, true);
  assert.equal(on.merges, true);
  const merge = setKind(setStepField(on, "build", { routes: { issues: "done" } }), "build", "merge");
  assert.deepEqual(checkDraft(merge).problems.filter((p) => p.severity === "error"), []);
  const off = setMerges(merge, false);
  assert.equal(off.merges, false);
  const problem = checkDraft(off).problems.find((p) => p.field === "merges")!;
  assert.equal(problem.severity, "error");
  assert.deepEqual(problemPlace(problem, off), { kind: "settings", label: "Track settings" });
});

test("turning Merges PRs on its own on then off leaves a track that didn't merge unchanged", () => {
  assert.ok(sameDraft(setMerges(setMerges(quick, true), false), quick));
  assert.ok(!sameDraft(setMerges(quick, true), quick));
  assert.ok(!sameDraft(setMerges({ ...quick, merges: true }, false), { ...quick, merges: true }));
});

test("turning Merges PRs on its own on keeps the track's author list, and off drops it", () => {
  const listed = { ...quick, merges: { authors: ["app/dependabot"] } };
  assert.deepEqual(setMerges(listed, true).merges, { authors: ["app/dependabot"] });
  assert.equal(setMerges(listed, false).merges, false);
});
