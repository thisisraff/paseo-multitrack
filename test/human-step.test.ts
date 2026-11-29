import { test } from "node:test";
import assert from "node:assert/strict";
import { humanStep, stepButtons, type DeployInfo, type HumanStep } from "../shared/human-step.ts";
import type { DeployRunView } from "../shared/rpc.ts";
import type { PrState } from "../shared/pull-request.ts";
import { parseTrack } from "../shared/track-schema.ts";
import { findStep, requestDetour, trackView, type Track } from "../shared/tracks.ts";
import { DEPENDABOT_TEMPLATE, builtinTracks } from "./fixtures/templates.ts";

const feature = builtinTracks.find("feature")!;
const research = builtinTracks.find("research")!;
const at = (stepId: string, state?: PrState) => ({
  stepId,
  pr: state ? { number: 42, url: "https://github.com/o/r/pull/42", state } : null,
});

test("Tests & QA offers Done with Tests & QA while the PR isn't merged, without promising Deploy, which the project may skip", () => {
  for (const state of [undefined, "draft", "open", "closed"] as const) {
    const step = humanStep(feature, at("test", state))!;
    assert.deepEqual(step.done, { label: "Done with Tests & QA", primary: false }, String(state));
  }
});

test("a merged PR makes Done with Tests & QA the main action", () => {
  const step = humanStep(feature, at("test", "merged"))!;
  assert.deepEqual(step.done, { label: "PR merged · Done with Tests & QA", primary: true });
});

test("agent steps, Backlog and Done aren't human steps", () => {
  for (const stepId of ["backlog", "build", "review", "done"]) assert.equal(humanStep(feature, at(stepId)), null, stepId);
  assert.equal(humanStep(feature, at("nope")), null);
});

test("Decide is a human step without Request changes", () => {
  const step = humanStep(research, at("decide"))!;
  assert.equal(step.done!.label, "Done with Decide → Done");
  assert.equal(step.requestChanges, null);
});

test("a human step at the end of a track has nowhere to go but is still finished by you", () => {
  const track: Track = { ...feature, steps: feature.steps.filter((c) => c.id !== "done" && c.id !== "deploy") };
  assert.equal(humanStep(track, at("test"))!.done!.label, "Done with Tests & QA");
});

test("Tests & QA offers Request changes to the changes step, skipping the step its done leads to", () => {
  assert.deepEqual(humanStep(feature, at("test", "open"))!.requestChanges, { changesStep: "build", skipLabel: "Skip Review", reopenPr: false });
  assert.deepEqual(humanStep(builtinTracks.find("bugfix")!, at("test"))!.requestChanges, { changesStep: "fix", skipLabel: "Skip Review", reopenPr: false });
});

test("no Skip toggle when the changes step already comes straight back", () => {
  const track: Track = {
    ...feature,
    steps: feature.steps.map((c) => (c.id === "build" ? { ...c, routes: { done: "test" } } : c)),
  };
  assert.equal(humanStep(track, at("test"))!.requestChanges!.skipLabel, null);
});

test("Request changes skips Review on Feature, Bug fix and Quick fix, but skips nothing on a track that merges on its own", () => {
  for (const id of ["feature", "bugfix", "quick"]) {
    const track = builtinTracks.find(id)!;
    const detour = requestDetour(track, findStep(track, "test")!);
    assert.deepEqual([detour?.skipped.id, detour?.returnTo.id], ["review", "qa"], id);
  }
  assert.equal(requestDetour(DEPENDABOT_TEMPLATE, findStep(DEPENDABOT_TEMPLATE, "review")!), null);
  assert.deepEqual(humanStep(DEPENDABOT_TEMPLATE, at("review", "open"))!.requestChanges, { changesStep: "fix", skipLabel: null, reopenPr: false });
});

test("a merged PR keeps Request changes, whose changes then go into a follow-up PR", () => {
  assert.deepEqual(humanStep(feature, at("test", "merged"))!.requestChanges, { changesStep: "build", skipLabel: "Skip Review", reopenPr: false });
});

test("a closed PR keeps Request changes, which then has to reopen it", () => {
  assert.equal(humanStep(feature, at("test", "closed"))!.requestChanges!.reopenPr, true);
  for (const state of [undefined, "draft", "open"] as const) assert.equal(humanStep(feature, at("test", state))!.requestChanges!.reopenPr, false);
});

test("a user track's human step offers Done with and Request changes from its track view", () => {
  const docs = trackView(
    parseTrack({
      id: "docs",
      name: "Docs",
      steps: [
        { id: "draft", name: "Draft", prompt: "Draft it", exit: "approve" },
        { id: "check", name: "Check", exit: "human", changes: "draft" },
      ],
    }),
  );
  const step = humanStep(docs, at("check"))!;
  assert.deepEqual(step.done, { label: "Done with Check → Done", primary: false });
  assert.deepEqual(step.requestChanges, { changesStep: "draft", skipLabel: null, reopenPr: false });
  assert.equal(humanStep(docs, at("draft")), null);
});

test("Deploy is a human step like any other: Done with Deploy → Done, Merge PR while the PR is open, and Request changes to Build or Fix, merged or not", () => {
  assert.deepEqual(humanStep(feature, at("deploy"))!.done, { label: "Done with Deploy → Done", primary: false });
  assert.deepEqual(humanStep(feature, at("deploy", "open"))!.merge, { prNumber: 42, label: "Merge PR #42 → Done" });
  assert.deepEqual(humanStep(feature, at("deploy", "merged"))!.done, { label: "PR merged · Done with Deploy", primary: true });
  for (const state of [undefined, "open", "merged"] as const) {
    assert.deepEqual(humanStep(feature, at("deploy", state))!.requestChanges, { changesStep: "build", skipLabel: "Skip Review", reopenPr: false }, String(state));
    assert.equal(humanStep(feature, at("deploy", state))!.deploy, null, String(state));
  }
  assert.equal(humanStep(builtinTracks.find("bugfix")!, at("deploy"))!.requestChanges!.changesStep, "fix");
});

test("an open PR in Tests & QA makes Merge PR the main action, with Done with Tests & QA beside it", () => {
  for (const track of [feature, builtinTracks.find("bugfix")!]) {
    const step = humanStep(track, at("test", "open"))!;
    assert.deepEqual(step.merge, { prNumber: 42, label: "Merge PR #42" }, track.id);
    assert.deepEqual(step.done, { label: "Done with Tests & QA", primary: false }, track.id);
    assert.ok(step.requestChanges, track.id);
  }
});

test("Merge PR is offered only for an open PR", () => {
  for (const state of [undefined, "draft", "closed", "merged"] as const) {
    assert.equal(humanStep(feature, at("test", state))!.merge, null, String(state));
    assert.equal(humanStep(feature, at("deploy", state))!.merge, null, String(state));
  }
});

test("a user track's human step offers Merge PR too, leading to its next step", () => {
  assert.deepEqual(humanStep(research, at("decide", "open"))!.merge, { prNumber: 42, label: "Merge PR #42 → Done" });
});

test("Done with and Merge PR name the step the done route leads to, not the next one by position", () => {
  const track: Track = { ...feature, steps: feature.steps.map((c) => (c.id === "test" ? { ...c, routes: { done: "done" } } : c)) };
  const step = humanStep(track, at("test", "open"))!;
  assert.equal(step.done!.label, "Done with Tests & QA → Done");
  assert.equal(step.merge!.label, "Merge PR #42 → Done");
});

test("while the step's hooks run, wait for you or have stopped on a failure, Done with and Merge PR are hidden; Request changes stays", () => {
  for (const state of ["running", "held", "failed", "needs_you", "stopped"] as const) {
    const wrapup = { state };
    for (const stepId of ["test", "deploy"]) {
      const step = humanStep(feature, { ...at(stepId, "open"), wrapup })!;
      assert.deepEqual([step.done, step.merge, step.requestChanges?.changesStep], [null, null, "build"], `${stepId} ${state}`);
    }
  }
  assert.ok(humanStep(feature, { ...at("test", "open"), wrapup: { state: "done" } })!.done, "a finished list changes nothing");
});

const step = (part: Partial<HumanStep>): HumanStep => ({ done: { label: "Done with Tests & QA → Deploy", primary: false }, merge: null, rebase: null, requestChanges: null, deploy: null, ...part });
const deploy = (status: NonNullable<HumanStep["deploy"]>["status"], action: NonNullable<HumanStep["deploy"]>["action"] = null) => ({ status, action, disabledReason: null });
const shown = { infoFailed: false, changes: true };

test("an open PR's Merge is the step's one filled button, with Done and Request changes beside it", () => {
  assert.deepEqual(stepButtons(step({ merge: { prNumber: 42, label: "Merge PR #42 → Deploy" } }), shown), { primary: "merge", secondaries: ["done", "changes"] });
});

test("without a PR to merge, Done with is the filled button", () => {
  assert.deepEqual(stepButtons(step({}), shown), { primary: "done", secondaries: ["changes"] });
  assert.deepEqual(stepButtons(step({}), { ...shown, changes: false }), { primary: "done", secondaries: [] });
});

test("while the step's hooks run there's no Done, only Request changes", () => {
  assert.deepEqual(stepButtons(step({ done: null }), shown), { primary: null, secondaries: ["changes"] });
});

test("Deploy's info that couldn't load makes Reload the filled button", () => {
  assert.deepEqual(stepButtons(step({ deploy: deploy("manual") }), { ...shown, infoFailed: true }), { primary: "reload", secondaries: ["done", "changes"] });
});

test("a running deploy offers only Stop deploy", () => {
  assert.deepEqual(stepButtons(step({ done: null, deploy: deploy("running", "stop") }), shown), { primary: null, secondaries: ["stop"] });
});

test("Deploy… leads a ready deploy, and Redeploy… puts Request changes before Done", () => {
  assert.deepEqual(stepButtons(step({ deploy: deploy("ready", "deploy") }), shown), { primary: "deploy", secondaries: ["done", "changes"] });
  assert.deepEqual(stepButtons(step({ deploy: deploy("failed", "retry") }), shown), { primary: "deploy", secondaries: ["changes", "done"] });
});

test("a manual or finished deploy makes Done the filled button; one still checking leaves no filled button", () => {
  for (const status of ["manual", "succeeded"] as const) assert.deepEqual(stepButtons(step({ deploy: deploy(status) }), shown), { primary: "done", secondaries: ["changes"] }, status);
  assert.deepEqual(stepButtons(step({ deploy: deploy("checking") }), shown), { primary: null, secondaries: ["done", "changes"] });
});

// The old Deploy step, as humanStep builds it from a run and Deploy's info: Done is filled exactly when the old if-chain filled it, bar the one change below.
const oldDeploy: Track = { ...feature, steps: feature.steps.map((c) => (c.id === "deploy" ? { ...c, deploy: true as const } : c)) };
const run = (kind: "deploy" | "check", state: string) => ({ kind, state }) as unknown as DeployRunView;
const deployButtons = (deployRun: DeployRunView | null, info: Pick<DeployInfo, "recipe"> | undefined) =>
  stepButtons(humanStep(oldDeploy, { ...at("deploy"), deploy: deployRun }, info && { ...info, waitingFor: null })!, { infoFailed: !info, changes: true });

test("Deploy's info that couldn't load leaves Done beside Reload unfilled, even after a deploy succeeded", () => {
  // Before stepButtons, a succeeded deploy filled Done next to the filled Reload: two filled buttons.
  for (const deployRun of [null, run("deploy", "succeeded"), run("deploy", "failed"), run("check", "running")]) {
    assert.deepEqual(deployButtons(deployRun, undefined), { primary: "reload", secondaries: ["done", "changes"] }, deployRun?.state ?? "no run");
  }
});

test("a deploy that's checking, or waiting for a Deploy… or Redeploy…, never fills Done", () => {
  assert.deepEqual(deployButtons(run("check", "running"), { recipe: "command" }), { primary: null, secondaries: ["done", "changes"] });
  assert.deepEqual(deployButtons(null, { recipe: "command" }), { primary: "deploy", secondaries: ["done", "changes"] });
  for (const state of ["failed", "unknown"]) assert.deepEqual(deployButtons(run("deploy", state), { recipe: "command" }), { primary: "deploy", secondaries: ["changes", "done"] }, state);
});

test("a manual or succeeded deploy with its info loaded fills Done", () => {
  assert.deepEqual(deployButtons(null, { recipe: "manual" }), { primary: "done", secondaries: ["changes"] });
  assert.deepEqual(deployButtons(run("deploy", "succeeded"), { recipe: "command" }), { primary: "done", secondaries: ["changes"] });
});

const conflicting = (over: Record<string, unknown> = {}) => ({ ...at("test", "open"), workspaceId: "wks_1", archivedAt: null, prConflictsWith: "main", ...over });

test("an open PR that conflicts with its base is rebased first, by the step's changes step", () => {
  assert.deepEqual(humanStep(feature, conflicting())!.rebase, { prNumber: 42, base: "main" });
});

test("no rebase without PR conflicts, a changes step, an open PR, or a PR the board keeps fresh", () => {
  const noChanges: Track = { ...feature, steps: feature.steps.map((s) => (s.id === "test" ? { ...s, changes: undefined } : s)) };
  assert.equal(humanStep(noChanges, conflicting())!.rebase, null, "no changes step");
  assert.equal(humanStep(feature, conflicting({ prConflictsWith: null }))!.rebase, null, "no conflicts");
  assert.equal(humanStep(feature, conflicting({ pr: { number: 42, url: "u", state: "draft" } }))!.rebase, null, "a draft has no Merge to stand in for");
  assert.equal(humanStep(feature, conflicting({ workspaceId: null }))!.rebase, null, "not kept fresh");
  assert.equal(humanStep(feature, conflicting({ wrapup: { state: "running" } }))!.rebase, null, "hooks first");
});

test("a conflicting PR's rebase takes Merge's place as the filled button; Merge isn't offered", () => {
  const conflicts = step({ merge: { prNumber: 42, label: "Merge PR #42 → Deploy" }, rebase: { prNumber: 42, base: "main" } });
  assert.deepEqual(stepButtons(conflicts, shown), { primary: "rebase", secondaries: ["done", "changes"] });
});
