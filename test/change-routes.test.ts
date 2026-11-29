import { test } from "node:test";
import assert from "node:assert/strict";
import { changeRoutes } from "../shared/change-routes.ts";
import { trackView, type Track } from "../shared/tracks.ts";
import { parseTrack } from "../shared/track-schema.ts";
import { builtinTracks } from "./fixtures/templates.ts";

const feature = builtinTracks.find("feature")!;
const research = builtinTracks.find("research")!;
const task = (over: Partial<Parameters<typeof changeRoutes>[1]> = {}) => ({ stepId: "build", gate: null, pr: null, ball: {}, ...over });

test("a human step with a changes step sends back there, offering to skip Review", () => {
  assert.deepEqual(changeRoutes(feature, task({ stepId: "test" })), [{ kind: "changes-step", stepId: "build", name: "Build", skipLabel: "Skip Review", reopenPr: false }]);
});

test("a closed PR tells the changes step's agent to reopen it", () => {
  const [route] = changeRoutes(feature, task({ stepId: "test", pr: { number: 4, url: "https://github.com/o/r/pull/4", state: "closed" } }));
  assert.ok(route?.kind === "changes-step" && route.reopenPr);
});

test("a changes step whose done comes straight back has no skip toggle", () => {
  const track: Track = trackView(
    parseTrack({ id: "docs", name: "Docs", steps: [{ id: "draft", name: "Draft", prompt: "Draft it", exit: "approve" }, { id: "check", name: "Check", exit: "human", changes: "draft" }] }),
  );
  const [route] = changeRoutes(track, task({ stepId: "check" }));
  assert.ok(route?.kind === "changes-step");
  assert.equal(route.skipLabel, null);
});

test("an approval gate requests changes in place, or rejects to Backlog last", () => {
  assert.deepEqual(changeRoutes(research, task({ stepId: "research", gate: "approval" })), [{ kind: "gate" }, { kind: "reject" }]);
});

test("a plan request keeps planning", () => {
  assert.deepEqual(changeRoutes(feature, task({ stepId: "plan", ball: { request: { kind: "plan" } } })), [{ kind: "keep-planning" }]);
});

test("a permission request and a step without a changes route offer no form", () => {
  assert.deepEqual(changeRoutes(feature, task({ stepId: "build", ball: { request: { kind: "permission" } } })), []);
  assert.deepEqual(changeRoutes(research, task({ stepId: "decide" })), []);
});

