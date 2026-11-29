import { test } from "node:test";
import assert from "node:assert/strict";
import { findStep, routeSummary, type Track } from "../shared/tracks.ts";
import { OUTCOME_INSTRUCTIONS, outcomeInstructions } from "../shared/outcome.ts";
import { BUILTIN_TRACKS } from "./fixtures/templates.ts";

const feature = BUILTIN_TRACKS.find((t) => t.id === "feature")!;
const col = (track: Track, id: string) => findStep(track, id)!;

test("Build's routes: done goes on, everything else waits for the developer", () => {
  assert.equal(routeSummary(feature, col(feature, "build")), "done → Run tests; question, blocked and issues → stay here for the developer");
});

test("Review sends issues back to Build", () => {
  assert.equal(routeSummary(feature, col(feature, "review")), "done → QA; issues → back to Build; question and blocked → stay here for the developer");
  assert.equal(routeSummary(feature, col(feature, "qa")), "done → Tests & QA; issues → back to Build; question and blocked → stay here for the developer");
});

test("an approval step waits for approval before its next step", () => {
  assert.equal(routeSummary(feature, col(feature, "plan")), "done → waits for the developer's approval, then Build; question, blocked and issues → stay here for the developer");
});

test("the last step before Done names Done", () => {
  const track: Track = { ...feature, id: "t", steps: [col(feature, "backlog"), { id: "build", name: "Build", exit: "auto", agent: true }, col(feature, "done")] };
  assert.equal(routeSummary(track, col(track, "build")), "done → Done; question, blocked and issues → stay here for the developer");
});

test("a run's detour replaces done's target", () => {
  assert.equal(routeSummary(feature, col(feature, "build"), { doneTo: col(feature, "test") }), "done → Tests & QA; question, blocked and issues → stay here for the developer");
});

test("the footer lists the routes, or tells a hook what its report does and that it never moves the task", () => {
  const routed = outcomeInstructions({ routes: "done → Review" });
  assert.ok(routed.startsWith(OUTCOME_INSTRUCTIONS));
  assert.match(routed, /Where each outcome sends the task: done → Review\.$/);
  assert.doesNotMatch(routed, /never moves the task/);
  const hook = outcomeInstructions({ hook: { next: "Build's own work start" } });
  assert.ok(hook.endsWith("\nWhere each outcome sends the task: done lets Build's own work start; issues, question or blocked stop the task here for the developer. Your report never moves the task."), hook);
});
