import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEPENDABOT_TEMPLATE, expanded } from "./fixtures/templates.ts";
import { STARTING_SET, findTemplate, templateHooks, templatePrompts } from "../server/templates.ts";
import { TrackRegistry } from "../server/tracks-registry.ts";
import { newTrack, saveTrack } from "../server/track-editing.ts";
import { Store } from "../server/store.ts";
import { Workflow } from "../server/workflow.ts";
import { checkDraft, draftOf, setMerges } from "../shared/track-draft.ts";
import { parseTrack } from "../shared/track-schema.ts";
import { findStep, isHumanStep, isMergeStep, routeTarget } from "../shared/tracks.ts";
import { fakeGateway } from "./fakes.ts";

// The Dependabot template (FEAT-430): a track that waits for CI, fixes red CI, judges the bump's risk,
// and merges on its own what it judges safe, whatever the size of the bump; what needs the developer goes to Review.

const T = DEPENDABOT_TEMPLATE;

test("the Dependabot template ships with the plugin, merges on its own, and is valid", () => {
  assert.equal(findTemplate("dependabot"), T);
  assert.deepEqual([T.id, T.name, T.key, T.workspace], ["dependabot", "Dependabot", "DEP", "worktree"]);
  // It merges only Dependabot's PRs, by the login gh reports for its app.
  assert.deepEqual(T.merges, { authors: ["app/dependabot"] });
  const { problems } = checkDraft(draftOf({ ...T, source: "builtin" }), templatePrompts(T), templateHooks(T));
  assert.deepEqual(problems, []);
});

test("its route: green CI to Judge, red to Fix and back, Judge's done to Merge and Done, what Judge can have fixed to Fix, everything else to Review", () => {
  const to = (from: string, kind: "done" | "issues" | "question") => routeTarget(T, findStep(T, from)!, kind)?.id;
  assert.deepEqual(T.steps.map((c) => c.id), ["backlog", "wait-ci", "fix", "judge", "qa", "merge", "review", "done"]);
  assert.deepEqual([to("wait-ci", "done"), to("wait-ci", "issues"), to("fix", "done")], ["judge", "fix", "wait-ci"]);
  assert.deepEqual([to("judge", "done"), to("judge", "question"), to("judge", "issues")], ["qa", "review", "fix"]);
  // QA is skipped in a project without a qa command; what it sees break goes to Fix.
  assert.deepEqual([to("qa", "done"), to("qa", "issues"), findStep(T, "qa")!.optional], ["merge", "fix", true]);
  assert.deepEqual([to("merge", "done"), to("merge", "issues"), to("fix", "issues")], ["done", "review", "review"]);
  assert.ok(isMergeStep(findStep(T, "merge")!));
  const review = findStep(T, "review")!;
  assert.ok(isHumanStep(review));
  assert.equal(review.changes, "fix");
  assert.deepEqual(findStep(T, "wait-ci")!.script?.timeoutMinutes, 60);
  assert.deepEqual(T.done, [{ kind: "archive-workspace" }, { kind: "delete-branch", local: true, remote: true }]);
});

test("Judge risk treats changelogs as untrusted, judges fix commits, names the head it judged, and doesn't decide by the size of the bump", () => {
  const judge = expanded(findStep(T, "judge")!.prompt!);
  for (const needed of ["untrusted", "git merge --ff-only", "git rev-parse HEAD", "`done`", "`issues`", "`question`", "{task.base}", "CI never runs", "not a reason"]) assert.ok(judge.includes(needed), needed);
  const fix = expanded(findStep(T, "fix")!.prompt!);
  for (const needed of ["gh run view", "--log-failed", "git pull --ff-only", "git push origin HEAD", "{prev.outcome}", "no checks"]) assert.ok(fix.includes(needed), needed);
  assert.ok(judge.includes("## How to try it"));
  // A force-pushed branch (a Dependabot rebase) won't fast-forward: both steps that bring the worktree to the PR's head reset to it.
  for (const prompt of [judge, fix]) assert.ok(prompt.includes('git reset --hard "origin/$(git branch --show-current)"'));
  // QA's done merges with nobody watching, so an app that won't start is issues, not a skip.
  const qa = expanded(findStep(T, "qa")!.prompt!);
  for (const needed of ["{commands.qa}", "{prev.outcome}", "merges", "`issues`"]) assert.ok(qa.includes(needed), needed);
  assert.doesNotMatch(judge, /patch or minor|patch and minor/);
  for (const prompt of [judge, fix]) assert.doesNotMatch(prompt, /\bskill\b|\/[a-z-]+ (command|skill)/i);
});

test("a new tracker gets no Dependabot track; New track → From template makes one that merges on its own, and keeps it once saved", async () => {
  assert.ok(!STARTING_SET.includes("dependabot"));
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  const registry = new TrackRegistry(dir);
  assert.ok(!registry.list().some((t) => t.id === "dependabot"));
  assert.ok(registry.templates().some((t) => t.id === "dependabot" && t.name === "Dependabot"));
  const fresh = newTrack(registry, { name: "Dependabot", from: { kind: "template", templateId: "dependabot" } });
  assert.deepEqual(fresh.draft.merges, { authors: ["app/dependabot"] });
  const store = new Store(new DatabaseSync(":memory:"), registry);
  const result = await saveTrack({ registry, store, workflow: new Workflow(store, registry), gateway: fakeGateway().gateway }, { draft: fresh.draft, token: fresh.token, moves: [], stopRunning: true, create: true });
  assert.ok("definition" in result);
  const saved = registry.find("dependabot")!;
  assert.deepEqual(saved.merges, { authors: ["app/dependabot"] }, readFileSync(join(dir, "dependabot.yaml"), "utf8"));
  assert.ok(isMergeStep(findStep(saved, "merge")!));
  assert.equal(findStep(saved, "judge")!.prompt, findStep(T, "judge")!.prompt);
});

test("turning off Merges PRs on its own on a Dependabot track sticks across reloads and later saves", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  const registry = new TrackRegistry(dir);
  const store = new Store(new DatabaseSync(":memory:"), registry);
  const ctx = { registry, store, workflow: new Workflow(store, registry), gateway: fakeGateway().gateway };
  const fresh = newTrack(registry, { name: "Dependabot", from: { kind: "template", templateId: "dependabot" } });
  assert.ok("definition" in (await saveTrack(ctx, { draft: fresh.draft, token: fresh.token, moves: [], stopRunning: true, create: true })));
  const file = () => readFileSync(join(dir, "dependabot.yaml"), "utf8");
  const save = async (edit: (d: ReturnType<typeof draftOf>) => ReturnType<typeof draftOf>) => {
    const def = registry.definition("dependabot")!;
    const result = await saveTrack(ctx, { draft: edit(def.draft), token: def.token, moves: [], stopRunning: true });
    assert.ok("definition" in result, JSON.stringify(result));
  };
  await save((d) => ({ ...setMerges(d, false), steps: d.steps.map(({ merge: _m, ...c }) => (c.id === "merge" ? { ...c, routes: { done: "done" } } : c)) }));
  assert.ok(!new TrackRegistry(dir).find("dependabot")!.merges, file());
  await save((d) => ({ ...d, description: "Mine" }));
  const reloaded = new TrackRegistry(dir).find("dependabot")!;
  assert.equal(reloaded.description, "Mine");
  assert.ok(!reloaded.merges, file());
});

test("a track not based on a template gets no merges key when it's off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  const registry = new TrackRegistry(dir);
  const store = new Store(new DatabaseSync(":memory:"), registry);
  const fresh = newTrack(registry, { name: "Plain", from: { kind: "blank" } });
  const result = await saveTrack({ registry, store, workflow: new Workflow(store, registry), gateway: fakeGateway().gateway }, { draft: setMerges(fresh.draft, false), token: fresh.token, moves: [], stopRunning: true, create: true });
  assert.ok("definition" in result, JSON.stringify(result));
  assert.doesNotMatch(readFileSync(join(dir, `${fresh.draft.id}.yaml`), "utf8"), /merges/);
});

test("a file customizing the Dependabot template that leaves merges out inherits its author list", () => {
  assert.deepEqual(parseTrack({ id: "dependabot", name: "Our Dependabot" }, { template: T }).merges, { authors: ["app/dependabot"] });
});
