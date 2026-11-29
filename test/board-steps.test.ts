import { test } from "node:test";
import assert from "node:assert/strict";
import { boardSteps } from "../shared/board-steps.ts";
import { BUILTIN_TRACKS } from "./fixtures/templates.ts";

const quick = BUILTIN_TRACKS.find((t) => t.id === "quick")!;

test("a track with nothing stranded shows just its steps", () => {
  const steps = boardSteps(quick, [{ trackId: "quick", stepId: "build" }, { trackId: "feature", stepId: "ghost" }]);
  assert.deepEqual(steps.map((c) => c.id), ["backlog", "build", "review", "qa", "test", "deploy", "done"]);
});

test("each step a card holds but the track lacks shows once, muted, after Done", () => {
  const steps = boardSteps(quick, [
    { trackId: "quick", stepId: "polish" },
    { trackId: "quick", stepId: "verify" },
    { trackId: "quick", stepId: "polish" },
  ]);
  assert.deepEqual(steps.map((c) => c.id), ["backlog", "build", "review", "qa", "test", "deploy", "done", "polish", "verify"]);
  assert.deepEqual(steps[7], { id: "polish", name: "Unknown step: polish", agent: false, unknown: true });
});

test("Quick fix ends like Feature and Bug fix, so its cards in Tests & QA aren't stranded (BUG-62)", () => {
  // QUICK-10 and QUICK-56 sit in quick/test after a build that had the step ran the live plugin.
  const steps = boardSteps(quick, [{ trackId: "quick", stepId: "test" }]);
  assert.deepEqual(steps.filter((c) => "unknown" in c).map((c) => c.name), []);
  // Feature's Tests & QA has its own check, Merges cleanly; the rest ends the same.
  const tail = (id: string) => BUILTIN_TRACKS.find((t) => t.id === id)!.steps.slice(-3).map(({ changes: _, before, ...c }) => (c.id === "test" ? c : { ...c, ...(before ? { before } : {}) }));
  assert.deepEqual(tail("quick"), tail("feature"));
  assert.deepEqual(tail("quick"), tail("bugfix"));
});
