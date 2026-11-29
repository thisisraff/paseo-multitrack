import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultItem, doneSummary, firstSelection, flowCard, keepSelection, runOrder, selectionFor, trackArcs } from "../shared/track-flow.ts";
import { problemPlace, removeStep, removeHook, withRowIds, type DraftStep, type TrackDraft } from "../shared/track-draft.ts";

const steps: DraftStep[] = [
  { id: "build", name: "Build", agent: true, exit: "auto", prompt: "b" },
  { id: "review", name: "Review", agent: true, exit: "auto", prompt: "r", routes: { done: "test", issues: "fix" } },
  { id: "fix", name: "Fix", agent: true, exit: "auto", prompt: "f", continues: "build", routes: { done: "review" } },
  { id: "test", name: "Test", agent: false, exit: "human", changes: "build" },
];

test("the flow band's arcs: a route back is sent back, a forward skip is a skip, and continues draws none", () => {
  assert.deepEqual(
    trackArcs(steps).map((a) => [a.label, a.kind]),
    [
      ["Review → Test · done", "skip"],
      ["Fix → Review · done", "sent-back"],
      ["Test → Build · changes", "sent-back"],
    ],
  );
});

test("a route to the next step draws no arc, Request changes always does, and arcs carry board positions with Backlog first", () => {
  assert.deepEqual(trackArcs([{ id: "a", name: "A", agent: true, prompt: "a", routes: { done: "b", issues: "b" } }, { id: "b", name: "B", agent: false }]), []);
  const changes = trackArcs([{ id: "a", name: "A", agent: true, prompt: "a" }, { id: "b", name: "B", agent: false, changes: "a" }]);
  assert.deepEqual(changes, [{ from: 2, to: 1, fromId: "b", toId: "a", kind: "sent-back", label: "B → A · changes" }]);
});

test("a route to a step the track doesn't have draws no arc", () => {
  assert.deepEqual(trackArcs([{ id: "a", name: "A", agent: true, prompt: "a", routes: { issues: "gone" } }]), []);
});

test("a flow card says how its step moves on, counts its hooks and marks it optional", () => {
  const hook = { kind: "script" as const, name: "Lint", command: "lint" };
  assert.deepEqual(flowCard({ id: "a", name: "A", agent: true, exit: "auto", prompt: "a", before: [hook] }), { stepId: "a", name: "A", kind: "agent", movesOn: "→ automatic", hooks: 1, optional: false });
  assert.equal(flowCard({ id: "a", name: "A", agent: true, exit: "approve", prompt: "a" }).movesOn, "✋ you approve");
  assert.deepEqual(flowCard({ id: "c", name: "C", agent: false, script: { command: "npm test" }, optional: true }), { stepId: "c", name: "C", kind: "script", movesOn: "⌘ runs a command", hooks: 0, optional: true });
  assert.equal(flowCard({ id: "t", name: "T", agent: false, exit: "human" }).movesOn, "waits for you");
  assert.equal(flowCard({ id: "t", name: "T", agent: false, exit: "human" }).kind, "human");
});

const track = (over: Partial<TrackDraft> = {}): TrackDraft =>
  withRowIds({
    id: "t",
    name: "T",
    description: "",
    workspace: "worktree",
    steps: [
      { id: "build", name: "Build", agent: true, exit: "auto", prompt: "b", before: [{ kind: "script", name: "Lint", command: "lint" }, { kind: "agent", name: "QA", prompt: "q" }] },
      { id: "checks", name: "Checks", agent: false, script: { command: "npm test" } },
      { id: "test", name: "Test", agent: false, exit: "human" },
    ],
    done: [{ kind: "archive-workspace" }, { kind: "command", command: "make notes", timeoutMinutes: 5 }],
    ...over,
  });

test("Done's summary: the snapshot on a worktree track, then how many actions", () => {
  assert.equal(doneSummary(track()), "Snapshot · 2 actions");
  assert.equal(doneSummary(track({ workspace: "main", done: [{ kind: "archive-sessions" }] })), "1 action");
});

test("a step's run order is its hooks, then its own work: Prompt, Command or You", () => {
  const draft = track();
  assert.deepEqual(runOrder(draft, "build"), [
    { kind: "hook", index: 0, rowId: "build:0" },
    { kind: "hook", index: 1, rowId: "build:1" },
    { kind: "own", label: "Prompt" },
  ]);
  assert.deepEqual(runOrder(draft, "checks"), [{ kind: "own", label: "Command" }]);
  assert.deepEqual(runOrder(draft, "test"), [{ kind: "own", label: "You" }]);
});

test("Done's run order starts with Snapshot on a worktree track; a main checkout has none", () => {
  assert.deepEqual(runOrder(track(), "done"), [{ kind: "snapshot" }, { kind: "action", index: 0, rowId: "done:0" }, { kind: "action", index: 1, rowId: "done:1" }]);
  assert.deepEqual(runOrder(track({ workspace: "main", done: [{ kind: "archive-sessions" }] }), "done"), [{ kind: "action", index: 0, rowId: "done:0" }]);
});

test("picking a step selects its own work, Done its first action, and the editor opens on the first step", () => {
  const draft = track();
  assert.deepEqual(defaultItem(draft, "build"), { stepId: "build", item: "own" });
  assert.deepEqual(defaultItem(draft, "done"), { stepId: "done", item: "done:0" });
  assert.deepEqual(defaultItem(track({ done: [] }), "done"), { stepId: "done", item: "snapshot" });
  assert.deepEqual(firstSelection(draft), { stepId: "build", item: "own" });
  assert.deepEqual(firstSelection(track({ steps: [] })), { stepId: "done", item: "done:0" });
});

test("a problem's place selects its step and the hook or Done action it's on, or Track settings", () => {
  const draft = track();
  const select = (problem: Parameters<typeof problemPlace>[0]) => selectionFor(problemPlace(problem, draft), draft);
  assert.deepEqual(select({ message: "m", stepId: "build", field: "before.1", severity: "error" }), { stepId: "build", item: "build:1" });
  assert.deepEqual(select({ message: "m", stepId: "build", field: "prompt", severity: "error" }), { stepId: "build", item: "own" });
  assert.deepEqual(select({ message: "m", stepId: "done", field: "before.1", severity: "error" }), { stepId: "done", item: "done:1" });
  assert.equal(select({ message: "m", field: "id", severity: "error" }), "settings");
});

test("removing the selected hook selects its step's own work; removing the selected step selects the first step", () => {
  const draft = track();
  assert.deepEqual(keepSelection(removeHook(draft, "build", 1), { stepId: "build", item: "build:1" }), { stepId: "build", item: "own" });
  assert.deepEqual(keepSelection(draft, { stepId: "build", item: "build:1" }), { stepId: "build", item: "build:1" });
  assert.deepEqual(keepSelection(removeStep(draft, "test"), { stepId: "test", item: "own" }), { stepId: "build", item: "own" });
  assert.deepEqual(keepSelection(track({ workspace: "main" }), { stepId: "done", item: "snapshot" }), { stepId: "done", item: "done:0" });
});
