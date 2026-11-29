import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultFolded } from "../shared/step-fold.ts";

test("a step with cards starts expanded", () => {
  for (const stepId of ["define", "build", "test"]) assert.equal(defaultFolded(stepId, 2), false, stepId);
});

test("Backlog and Done start folded even with cards", () => {
  assert.equal(defaultFolded("backlog", 4), true);
  assert.equal(defaultFolded("done", 12), true);
});

test("an empty step starts folded", () => {
  for (const stepId of ["define", "build", "review"]) assert.equal(defaultFolded(stepId, 0), true, stepId);
});

