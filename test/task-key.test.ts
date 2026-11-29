import { test } from "node:test";
import assert from "node:assert/strict";
import { keyPrefix, parseTaskRef, taskKey } from "../shared/task-key.ts";
import { type Track } from "../shared/tracks.ts";
import { builtinTracks } from "./fixtures/templates.ts";

const userTrack = (id: string, key?: string): Track => ({ id, name: id, description: "", workspace: "worktree", steps: [], ...(key ? { key } : {}) });

test("a task key is the prefix and the task number", () => {
  assert.equal(taskKey("FEAT", 12), "FEAT-12");
});

test("a ref is a key in any case, a number with or without #, or a task id", () => {
  assert.deepEqual(parseTaskRef("FEAT-12"), { number: 12, prefix: "FEAT" });
  assert.deepEqual(parseTaskRef("feat-12"), { number: 12, prefix: "FEAT" });
  assert.deepEqual(parseTaskRef("#12"), { number: 12, prefix: null });
  assert.deepEqual(parseTaskRef("12"), { number: 12, prefix: null });
  assert.deepEqual(parseTaskRef("  `FEAT-12` "), { number: 12, prefix: "FEAT" });
  assert.deepEqual(parseTaskRef("tsk_0123456789ab"), { id: "tsk_0123456789ab" });
});

test("anything else isn't a ref", () => {
  for (const text of ["FEAT-", "12a", "", "  ", "FEAT 12", "#", "0", "-12", "FEAT-0"]) assert.equal(parseTaskRef(text), null, JSON.stringify(text));
});

test("the prefix is the track's key, else the id upper-cased: the client knows no template keys", () => {
  assert.equal(keyPrefix("docs", userTrack("docs", "DOC")), "DOC");
  assert.equal(keyPrefix("feature", builtinTracks.find("feature")), "FEAT");
  assert.equal(keyPrefix("bugfix", builtinTracks.find("bugfix")), "BUG");
  assert.equal(keyPrefix("quick", builtinTracks.find("quick")), "QUICK");
  assert.equal(keyPrefix("research", builtinTracks.find("research")), "RES");
  // A customized feature.yaml carries its template's key from the server; a track that's gone has only its id.
  assert.equal(keyPrefix("feature"), "FEATURE");
  assert.equal(keyPrefix("docs", userTrack("docs")), "DOCS");
  assert.equal(keyPrefix("ui-polish"), "UIPOLISH");
});
