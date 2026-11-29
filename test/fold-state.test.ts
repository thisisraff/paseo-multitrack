import { test } from "node:test";
import assert from "node:assert/strict";
import { createFoldStore } from "../client/fold-state.ts";

test("without a toggle, a section follows the defaults, which follow its card count", () => {
  const folds = createFoldStore();
  assert.equal(folds.isFolded("feature", "build", 0), true);
  // The empty Build step gets a card: it opens.
  assert.equal(folds.isFolded("feature", "build", 1), false);
  assert.equal(folds.isFolded("feature", "done", 5), true);
});

test("toggling a section overrides its default, in that track only", () => {
  const folds = createFoldStore();
  folds.toggle("feature", "done", 5);
  assert.equal(folds.isFolded("feature", "done", 5), false);
  assert.equal(folds.isFolded("bugfix", "done", 5), true);
  folds.toggle("feature", "build", 2);
  assert.equal(folds.isFolded("feature", "build", 2), true);
  assert.equal(folds.isFolded("bugfix", "build", 2), false);
});

test("a toggled section keeps its state when its card count changes", () => {
  const folds = createFoldStore();
  folds.toggle("feature", "build", 2);
  assert.equal(folds.isFolded("feature", "build", 3), true);
  folds.toggle("feature", "backlog", 1);
  assert.equal(folds.isFolded("feature", "backlog", 4), false);
});

test("toggling notifies subscribers until they unsubscribe", () => {
  const folds = createFoldStore();
  let calls = 0;
  const unsubscribe = folds.subscribe(() => calls++);
  folds.toggle("feature", "build", 2);
  assert.equal(calls, 1);
  unsubscribe();
  folds.toggle("feature", "build", 2);
  assert.equal(calls, 1);
});
