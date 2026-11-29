import { test } from "node:test";
import assert from "node:assert/strict";
import { backlogAction, primaryAction } from "../shared/primary-action.ts";
import type { PrState } from "../shared/pull-request.ts";
import { BACKLOG, DONE, type Track } from "../shared/tracks.ts";
import { builtinTracks } from "./fixtures/templates.ts";

const feature = builtinTracks.find("feature")!;
const bugfix = builtinTracks.find("bugfix")!;
const quick = builtinTracks.find("quick")!;
const research = builtinTracks.find("research")!;
/** One approval step straight before Done, which no built-in track has any more. */
const oneStep: Track = { id: "small", name: "Small", description: "", workspace: "worktree", steps: [BACKLOG, { id: "build", name: "Build", exit: "approve", agent: true }, DONE] };
const at = (stepId: string, opts: { gate?: "approval"; pr?: PrState } = {}) => ({
  stepId,
  gate: opts.gate ?? null,
  pr: opts.pr ? { number: 7, url: "https://github.com/o/r/pull/7", state: opts.pr } : null,
});

test("an open approval gate offers Approve, which only cleans up when approving reaches Done", () => {
  assert.deepEqual(primaryAction(feature, at("plan", { gate: "approval" })), { kind: "approve", label: "Approve", cleansUp: false });
  assert.deepEqual(primaryAction(oneStep, at("build", { gate: "approval" })), { kind: "approve", label: "Approve", cleansUp: true });
});

test("Approve doesn't clean up on a track that keeps its workspaces", () => {
  const keeps: Track = { ...oneStep, done: [] };
  assert.deepEqual(primaryAction(keeps, at("build", { gate: "approval" })), { kind: "approve", label: "Approve", cleansUp: false });
});

test("an approve step whose gate isn't open offers no shortcut", () => {
  for (const [track, stepId] of [[feature, "plan"], [bugfix, "diagnose"], [oneStep, "build"], [research, "research"]] as const) {
    assert.equal(primaryAction(track, at(stepId)), null, `${track.id}/${stepId}`);
  }
});

test("a human step offers its Done with step, cleaning up when it reaches Done", () => {
  assert.deepEqual(primaryAction(feature, at("test")), { kind: "complete-step", label: "Done with Tests & QA", cleansUp: false });
  assert.deepEqual(primaryAction(feature, at("test", { pr: "merged" })), { kind: "complete-step", label: "PR merged · Done with Tests & QA", cleansUp: false });
  assert.deepEqual(primaryAction(feature, at("deploy")), { kind: "complete-step", label: "Done with Deploy → Done", cleansUp: true });
  assert.deepEqual(primaryAction(research, at("decide")), { kind: "complete-step", label: "Done with Decide → Done", cleansUp: true });
});

test("Tests & QA with an open PR offers nothing on the sheet: Merge PR, its main action, needs its Are you sure", () => {
  assert.equal(primaryAction(feature, at("test", { pr: "open" })), null);
  assert.deepEqual(primaryAction(feature, at("test", { pr: "draft" })), { kind: "complete-step", label: "Done with Tests & QA", cleansUp: false });
});

test("Backlog and auto steps offer Advance to the next step", () => {
  assert.deepEqual(primaryAction(feature, at("backlog")), { kind: "advance", label: "Advance to Define", stepId: "define" });
  assert.deepEqual(primaryAction(feature, at("define")), { kind: "advance", label: "Advance to Plan", stepId: "plan" });
  assert.deepEqual(primaryAction(feature, at("build")), { kind: "advance", label: "Advance to Run tests", stepId: "run-tests" });
  assert.deepEqual(primaryAction(feature, at("review")), { kind: "advance", label: "Advance to QA", stepId: "qa" });
  assert.deepEqual(primaryAction(feature, at("qa")), { kind: "advance", label: "Advance to Tests & QA", stepId: "test" });
  assert.deepEqual(primaryAction(bugfix, at("fix")), { kind: "advance", label: "Advance to Review", stepId: "review" });
  assert.deepEqual(primaryAction(quick, at("build")), { kind: "advance", label: "Advance to Review", stepId: "review" });
  assert.deepEqual(primaryAction(quick, at("backlog")), { kind: "advance", label: "Advance to Build", stepId: "build" });
});

test("Advance follows an auto step's done route, as the workflow would", () => {
  const routed: Track = { ...feature, steps: feature.steps.map((c) => (c.id === "build" ? { ...c, routes: { done: "test" } } : c)) };
  assert.deepEqual(primaryAction(routed, at("build")), { kind: "advance", label: "Advance to Tests & QA", stepId: "test" });
});

test("Done, an unknown step and an auto step with nowhere to go offer nothing", () => {
  assert.equal(primaryAction(feature, at("done")), null);
  assert.equal(primaryAction(feature, at("nope")), null);
  const deadEnd: Track = { ...feature, steps: feature.steps.filter((c) => c.id !== "qa" && c.id !== "test" && c.id !== "deploy" && c.id !== "done") };
  assert.equal(primaryAction(deadEnd, at("review")), null);
});

test("Deploy offers Done with Deploy → Done like any human step, once its hooks have finished; nothing while they wait", () => {
  assert.deepEqual(primaryAction(feature, at("deploy")), { kind: "complete-step", label: "Done with Deploy → Done", cleansUp: true });
  assert.equal(primaryAction(feature, { ...at("deploy"), wrapup: { state: "held" } }), null);
});

const decideFirst: Track = { id: "decide", name: "Decide first", description: "", workspace: "main", steps: [BACKLOG, { id: "decide", name: "Decide", agent: false }, { id: "build", name: "Build", exit: "approve", agent: true }, DONE] };
const backlogAndDone: Track = { id: "bare", name: "Bare", description: "", workspace: "main", steps: [BACKLOG, DONE] };
const inBacklog = { stepId: "backlog", archivedAt: null };

test("a Backlog task on a track that opens with an agent step offers Start <step>", () => {
  const action = backlogAction(feature, inBacklog);
  assert.equal(action?.kind, "start");
  assert.equal(action?.label, "Start Define");
  assert.equal(action?.step.id, "define");
});

test("a Backlog task on a track that opens with a human step offers Advance to it, and doesn't skip to the first agent step", () => {
  const action = backlogAction(decideFirst, inBacklog);
  assert.equal(action?.kind, "advance");
  assert.equal(action?.label, "Advance to Decide");
  assert.equal(action?.step.id, "decide");
});

test("a track of only Backlog and Done offers Advance to Done", () => {
  assert.equal(backlogAction(backlogAndDone, inBacklog)?.label, "Advance to Done");
});

test("nothing is offered on an archived task, an unknown track, or outside Backlog", () => {
  assert.equal(backlogAction(feature, { stepId: "backlog", archivedAt: "2026-10-01T10:00:00.000Z" }), null);
  assert.equal(backlogAction(undefined, inBacklog), null);
  assert.equal(backlogAction(feature, { stepId: "build", archivedAt: null }), null);
});
