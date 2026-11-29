import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTrack } from "../shared/track-schema.ts";
import { firstStep, hasOwnWork, isHumanStep, isScriptStep } from "../shared/tracks.ts";
import { builtinTracks } from "./fixtures/templates.ts";

test("a track's first step is the agent step right after Backlog", () => {
  assert.equal(firstStep(builtinTracks.find("feature")!)?.name, "Define");
  assert.equal(firstStep(builtinTracks.find("quick")!)?.name, "Build");
  assert.equal(firstStep(builtinTracks.find("bugfix")!)?.name, "Diagnose");
  assert.equal(firstStep(builtinTracks.find("research")!)?.name, "Research");
});

test("a track whose step after Backlog is a human step has no first step to start", () => {
  const track = parseTrack({ id: "h", name: "H", steps: [{ id: "decide", name: "Decide" }, { id: "build", name: "Build", prompt: "p" }] });
  assert.equal(firstStep(track), undefined);
});

test("a script step has its own work: it's a first step, and not a human step", () => {
  const tests = { id: "tests", name: "Tests", agent: false, script: { command: "npm test" } };
  const track = { steps: [{ id: "backlog", name: "Backlog", agent: false }, tests, { id: "done", name: "Done", agent: false }] };
  assert.equal(isScriptStep(tests), true);
  assert.equal(hasOwnWork(tests), true);
  assert.equal(isHumanStep(tests), false);
  assert.equal(firstStep(track)?.id, "tests");
  const decide = { id: "decide", name: "Decide", agent: false };
  assert.deepEqual([isScriptStep(decide), hasOwnWork(decide), isHumanStep(decide)], [false, false, true]);
});
