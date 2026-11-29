import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOutcomeMarker } from "../shared/outcome.ts";

test("no text or no marker is no outcome", () => {
  assert.equal(parseOutcomeMarker(null), null);
  assert.equal(parseOutcomeMarker("All finished, nothing else."), null);
});

test("message is the text after the marker", () => {
  assert.deepEqual(parseOutcomeMarker("Wrapping up.\n\n[[outcome: done]] The plan:\n1. a\n2. b"), {
    kind: "done",
    message: "The plan:\n1. a\n2. b",
  });
});

test("message falls back to the text before a trailing marker", () => {
  assert.deepEqual(parseOutcomeMarker("Should playlists merge or overwrite?\n[[outcome: question]]"), {
    kind: "question",
    message: "Should playlists merge or overwrite?",
  });
});

test("markdown-escaped markers and casing are accepted", () => {
  assert.equal(parseOutcomeMarker("\\[\\[outcome: Done\\]\\] Test card.")?.kind, "done");
});

test("the last marker wins and unknown kinds are ignored", () => {
  assert.equal(parseOutcomeMarker("[[outcome: question]] a\n[[outcome: blocked]] b")?.kind, "blocked");
  assert.equal(parseOutcomeMarker("[[outcome: maybe]] hmm"), null);
});
