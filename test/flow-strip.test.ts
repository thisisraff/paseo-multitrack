import { test } from "node:test";
import assert from "node:assert/strict";
import { flowRail, flowStrip } from "../shared/flow-strip.ts";
import { builtinTracks } from "./fixtures/templates.ts";

const research = builtinTracks.find("research")!;

test("the flow strip has one segment per step of the track, Backlog and Done included", () => {
  const strip = flowStrip(research, "decide");
  assert.deepEqual(strip.segments, [
    { id: "backlog", state: "passed" },
    { id: "research", state: "passed" },
    { id: "decide", state: "current" },
    { id: "done", state: "future" },
  ]);
  assert.equal(strip.current, "Decide");
  assert.equal(strip.next, "Done");
});

test("in Backlog every later step is still to come, and next names the following one", () => {
  const strip = flowStrip(research, "backlog");
  assert.deepEqual(strip.segments.map((s) => s.state), ["current", "future", "future", "future"]);
  assert.equal(strip.next, "Research");
});

test("Done has no next", () => {
  const strip = flowStrip(research, "done");
  assert.equal(strip.current, "Done");
  assert.equal(strip.next, null);
  assert.deepEqual(strip.segments.map((s) => s.state), ["passed", "passed", "passed", "current"]);
});

test("a stranded task shows Unknown step, with no current segment", () => {
  const strip = flowStrip(research, "gone");
  assert.equal(strip.current, "Unknown step");
  assert.equal(strip.next, null);
  assert.ok(strip.segments.every((s) => s.state === "future"));
  assert.equal(strip.segments.length, 4);
});

test("without its track, the strip is empty and the step unknown", () => {
  assert.deepEqual(flowStrip(undefined, "build"), { segments: [], current: "Unknown step", next: null });
});

const at = (agentId: string, stepId: string | null, startedAt: string) => ({ agentId, stepId, startedAt });

test("the session rail has a line per step that ran a session, oldest session first, and joins the runs between them", () => {
  const feature = builtinTracks.find("feature")!;
  const rail = flowRail(feature, "build", [at("b2", "build", "2026-11-01T12:00:00.000Z"), at("d1", "define", "2026-11-01T09:00:00.000Z"), at("b1", "build", "2026-11-01T11:00:00.000Z")]);
  assert.deepEqual(rail.lines.slice(0, 4), [
    { id: "backlog", names: ["Backlog"], state: "passed", sessions: [] },
    { id: "define", names: ["Define"], state: "passed", sessions: ["d1"] },
    { id: "plan", names: ["Plan"], state: "passed", sessions: [] },
    { id: "build", names: ["Build"], state: "current", sessions: ["b1", "b2"] },
  ]);
  assert.deepEqual(rail.lines.slice(4), [{ id: "run-tests", names: feature.steps.slice(feature.steps.findIndex((c) => c.id === "run-tests")).map((c) => c.name), state: "future", sessions: [] }]);
  assert.deepEqual(rail.outside, []);
});

test("the current step keeps its own line with no session, and a session outside the track's steps is listed apart", () => {
  const rail = flowRail(research, "decide", [at("x", null, "2026-11-01T10:00:00.000Z"), at("gone", "removed", "2026-11-01T09:00:00.000Z")]);
  assert.deepEqual(rail.lines, [
    { id: "backlog", names: ["Backlog", "Research"], state: "passed", sessions: [] },
    { id: "decide", names: ["Decide"], state: "current", sessions: [] },
    { id: "done", names: ["Done"], state: "future", sessions: [] },
  ]);
  assert.deepEqual(rail.outside, ["gone", "x"]);
});
