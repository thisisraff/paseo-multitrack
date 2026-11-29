import { test } from "node:test";
import assert from "node:assert/strict";
import { promptParts } from "../shared/tracks.ts";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../server/store.ts";
import { deleteTrack, newTrack, previewTrack, renderTrack, resetTrack, saveTrack, trackDefinition } from "../server/track-editing.ts";
import { TrackRegistry } from "../server/tracks-registry.ts";
import { Workflow } from "../server/workflow.ts";
import { BUILTIN_PROMPTED_TRACKS } from "./fixtures/templates.ts";
import type { TrackDraft } from "../shared/track-draft.ts";
import { tracksSaveRpc } from "../shared/rpc.ts";
import { fakeGateway } from "./fakes.ts";

const DOCS = `id: docs
name: Docs
steps:
  # Write it.
  - id: draft
    name: Draft
    exit: approve
    prompt: Draft {task.title}
  - { id: check, name: Check, exit: human }
`;

function setup(files: Record<string, string> = { "docs.yaml": DOCS }) {
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const registry = new TrackRegistry(dir);
  let tick = 0;
  const store = new Store(new DatabaseSync(":memory:"), registry, () => new Date(Date.UTC(2026, 9, 7, 0, 0, tick++)).toISOString());
  const workflow = new Workflow(store, registry);
  const fake = fakeGateway();
  const ctx = { registry, store, workflow, gateway: fake.gateway };
  const definition = (id = "docs") => registry.definition(id)!;
  return { dir, registry, store, workflow, ctx, definition, ...fake };
}

const renamed = (draft: TrackDraft, name: string): TrackDraft => ({ ...draft, steps: draft.steps.map((c) => (c.id === "draft" ? { ...c, name } : c)) });

test("saving writes the track file in place, and the next list() sees it at once", async () => {
  const { ctx, definition, dir, registry } = setup();
  const before = definition();
  const result = await saveTrack(ctx, { draft: renamed(before.draft, "First draft"), token: before.token, moves: [], stopRunning: true });
  assert.ok("definition" in result);
  assert.equal(readFileSync(join(dir, "docs.yaml"), "utf8"), DOCS.replace("    name: Draft", "    name: First draft"));
  assert.equal(registry.find("docs")!.steps[1]!.name, "First draft");
  assert.notEqual(result.definition.token, before.token);
});

test("a stale token comes back as a conflict and leaves the file untouched", async () => {
  const { ctx, definition, dir } = setup();
  const before = definition();
  const theirs = DOCS.replace("name: Docs", "name: Docs (theirs)");
  writeFileSync(join(dir, "docs.yaml"), theirs);
  const result = await saveTrack(ctx, { draft: renamed(before.draft, "Mine"), token: before.token, moves: [], stopRunning: true });
  assert.ok("conflict" in result);
  assert.equal(result.conflict.draft.name, "Docs (theirs)");
  assert.equal(readFileSync(join(dir, "docs.yaml"), "utf8"), theirs);
});

test("an invalid draft is refused with the messages loading the file would give", async () => {
  const { ctx, definition, dir } = setup();
  const before = definition();
  const draft = { ...before.draft, steps: before.draft.steps.map((c) => (c.id === "check" ? { ...c, changes: "ghost" } : c)) };
  await assert.rejects(saveTrack(ctx, { draft, token: before.token, moves: [], stopRunning: true }), /check: changes "ghost", which isn't a step/);
  assert.equal(readFileSync(join(dir, "docs.yaml"), "utf8"), DOCS);
});

test("customizing a built-in writes <id>.yaml with its structure and each step's library reference", async () => {
  const { ctx, definition, dir, registry } = setup({});
  const before = definition("quick");
  const draft = { ...before.draft, steps: before.draft.steps.map((c) => (c.id === "build" ? { ...c, name: "Ship it" } : c)) };
  await saveTrack(ctx, { draft, token: before.token, moves: [], stopRunning: true });
  const text = readFileSync(join(dir, "quick.yaml"), "utf8");
  assert.equal(
    text,
    'id: quick\nsteps:\n  - id: build\n    name: Ship it\n    exit: auto\n    prompt: "{prompts.quick-build}"\n  - id: review\n    name: Review\n    exit: auto\n    routes:\n      issues: build\n' +
      "    prompt: |-\n      Build reported:\n\n      {outcome.build}\n\n      {prompts.review}\n" +
      '  - id: qa\n    name: QA\n    exit: auto\n    optional: true\n    routes:\n      issues: build\n    prompt: "{prompts.qa}"\n' +
      "  - id: test\n    name: Tests & QA\n    exit: human\n    changes: build\n  - id: deploy\n    name: Deploy\n    exit: human\n    changes: build\n    optional: true\n",
  );
  assert.equal(registry.find("quick")!.source, "customized");
  assert.ok(existsSync(join(dir, "quick.yaml")));
});

const THREE = `id: docs
name: Docs
steps:
  - { id: draft, name: Draft, exit: auto, prompt: Draft it }
  - { id: polish, name: Polish, exit: auto, prompt: Polish it }
  - { id: check, name: Check, exit: human }
`;

/** A docs task sitting in `stepId`, with a working agent there. */
async function taskIn(s: ReturnType<typeof setup>, stepId: string) {
  const task = s.store.createTask({ title: "Write the guide", description: "", trackId: "docs", projectPath: "/repo", projectName: "repo" });
  await s.workflow.move(s.gateway, task.id, stepId, { stopRunning: true, runAutomation: false });
  const { agentId } = await s.workflow.startStepSession(s.gateway, task.id);
  return { task, agentId };
}

const withoutPolish = (draft: TrackDraft): TrackDraft => ({ ...draft, steps: draft.steps.filter((c) => c.id !== "polish") });

test("a save that strands tasks without a target for their step comes back stranded, with nothing written", async () => {
  const s = setup({ "docs.yaml": THREE });
  await taskIn(s, "polish");
  const before = s.definition();
  const result = await saveTrack(s.ctx, { draft: withoutPolish(before.draft), token: before.token, moves: [], stopRunning: true });
  assert.deepEqual(result, { stranded: [{ stepId: "polish", count: 1 }] });
  assert.equal(readFileSync(join(s.dir, "docs.yaml"), "utf8"), THREE);
});

test("stranded tasks move to their target without its automation, stopping the running agent, as a move by you", async () => {
  const s = setup({ "docs.yaml": THREE });
  const { task, agentId } = await taskIn(s, "polish");
  const before = s.definition();
  const started = s.created.length;
  const result = await saveTrack(s.ctx, { draft: withoutPolish(before.draft), token: before.token, moves: [{ from: "polish", to: "draft" }], stopRunning: true });
  assert.ok("definition" in result);
  assert.equal(s.store.getTask(task.id).stepId, "draft");
  assert.equal(s.created.length, started, "the target's agent isn't started");
  assert.deepEqual(s.stopped, [agentId]);
  assert.ok(s.store.events(task.id).some((e) => e.summary === "Moved by you: polish → Draft"));
});

test("stranded tasks moved to Done keep their workspace", async () => {
  const s = setup({ "docs.yaml": THREE });
  const { task } = await taskIn(s, "polish");
  const before = s.definition();
  await saveTrack(s.ctx, { draft: withoutPolish(before.draft), token: before.token, moves: [{ from: "polish", to: "done" }], stopRunning: false });
  assert.equal(s.store.getTask(task.id).stepId, "done");
  assert.deepEqual(s.archived, []);
  assert.deepEqual(s.stopped, []);
});

test("a move to a step the draft doesn't have is refused", async () => {
  const s = setup({ "docs.yaml": THREE });
  await taskIn(s, "polish");
  const before = s.definition();
  await assert.rejects(saveTrack(s.ctx, { draft: withoutPolish(before.draft), token: before.token, moves: [{ from: "polish", to: "ghost" }], stopRunning: true }), /ghost isn't a step/);
  assert.equal(readFileSync(join(s.dir, "docs.yaml"), "utf8"), THREE);
});

test("the YAML tab's text is exactly what the following save writes", async () => {
  const { ctx, definition, dir, registry } = setup();
  const before = definition();
  const draft = renamed(before.draft, "Outline");
  const shown = renderTrack(registry, draft);
  await saveTrack(ctx, { draft, token: before.token, moves: [], stopRunning: true });
  assert.equal(readFileSync(join(dir, "docs.yaml"), "utf8"), shown);
});

const MY_QUICK = "id: quick\nsteps:\n  - { id: build, name: Build, exit: approve }\n  - { id: polish, name: Polish, exit: human }\n";

test("resetting a customized track deletes its file, so the built-in applies again", async () => {
  const s = setup({ "quick.yaml": MY_QUICK });
  const before = s.definition("quick");
  const result = await resetTrack(s.ctx, { trackId: "quick", token: before.token, moves: [], stopRunning: true });
  assert.ok("definition" in result);
  assert.equal(result.definition.source, "builtin");
  assert.ok(!existsSync(join(s.dir, "quick.yaml")));
});

test("resetting asks where the tasks of steps only your file had go, and moves them", async () => {
  const s = setup({ "quick.yaml": MY_QUICK });
  const task = s.store.createTask({ title: "Tidy", description: "", trackId: "quick", projectPath: "/repo", projectName: "repo" });
  await s.workflow.move(s.gateway, task.id, "polish", { stopRunning: true, runAutomation: false });
  const before = s.definition("quick");
  assert.deepEqual(await resetTrack(s.ctx, { trackId: "quick", token: before.token, moves: [], stopRunning: true }), { stranded: [{ stepId: "polish", count: 1 }] });
  assert.ok(existsSync(join(s.dir, "quick.yaml")));
  await resetTrack(s.ctx, { trackId: "quick", token: before.token, moves: [{ from: "polish", to: "build" }], stopRunning: true });
  assert.equal(s.store.getTask(task.id).stepId, "build");
  assert.ok(!existsSync(join(s.dir, "quick.yaml")));
});

test("resetting a deleted built-in you brought back with a file restores the built-in", async () => {
  const s = setup({ "quick.yaml": MY_QUICK });
  s.registry.delete("quick", s.definition("quick").token);
  writeFileSync(join(s.dir, "quick.yaml"), MY_QUICK);
  const before = s.definition("quick");
  const result = await resetTrack(s.ctx, { trackId: "quick", token: before.token, moves: [{ from: "polish", to: "build" }], stopRunning: true });
  assert.ok("definition" in result);
  assert.equal(result.definition.source, "builtin");
  assert.ok(new TrackRegistry(s.dir).find("quick"), "stays after a restart");
});

test("a stale token stops a reset, and only customized tracks can be reset", async () => {
  const s = setup({ "quick.yaml": MY_QUICK });
  const result = await resetTrack(s.ctx, { trackId: "quick", token: "stale", moves: [], stopRunning: true });
  assert.ok("conflict" in result);
  assert.ok(existsSync(join(s.dir, "quick.yaml")));
  await assert.rejects(resetTrack(s.ctx, { trackId: "bugfix", token: "none", moves: [], stopRunning: true }), /isn't a customized built-in/);
});

const SPIKE = "id: spike\nname: Spike\ntemplate: feature\nsteps:\n  - { id: build, name: Code it, exit: auto }\n  - { id: check, name: Check, exit: human }\n";

test("a track based on a template under another id: editing a prompt writes it, resetting it writes the template's reference again", async () => {
  const { ctx, definition, dir } = setup({ "spike.yaml": SPIKE });
  const before = definition("spike");
  const edited = { ...before.draft, steps: before.draft.steps.map((c) => (c.id === "build" ? { ...c, prompt: "Mine", inherited: undefined } : c)) };
  const saved = await saveTrack(ctx, { draft: edited, token: before.token, moves: [], stopRunning: true });
  assert.ok("definition" in saved);
  assert.match(readFileSync(join(dir, "spike.yaml"), "utf8"), /prompt: \|-\n\s+Mine/);
  const reset = { ...saved.definition.draft, steps: saved.definition.draft.steps.map((c) => (c.id === "build" ? { ...c, prompt: saved.definition.templatePrompts.build!, inherited: true } : c)) };
  const again = await saveTrack(ctx, { draft: reset, token: saved.definition.token, moves: [], stopRunning: true });
  assert.ok("definition" in again);
  const text = readFileSync(join(dir, "spike.yaml"), "utf8");
  assert.match(text, /prompt: "\{prompts\.build\}"/);
  assert.doesNotMatch(text, /Mine/);
  assert.match(text, /template: feature/);
});

test("a new blank track is a draft: Backlog, Work (yours), Done, with an id and key from its name, and nothing written", () => {
  const { registry, dir } = setup({});
  const fresh = newTrack(registry, { name: "Docs", from: { kind: "blank" } });
  assert.deepEqual(fresh.draft, { id: "docs", name: "Docs", key: "DOCS", description: "", workspace: "worktree", steps: [{ id: "work", name: "Work", agent: false, exit: "human" }], done: [{ kind: "archive-workspace" }] });
  assert.equal(fresh.file, null);
  assert.equal(fresh.token, "none");
  assert.equal(fresh.template, null);
  assert.deepEqual(fresh.taskCounts, {});
  assert.deepEqual(readdirSync(dir), ["README.md"]);
  assert.equal(registry.find("docs"), undefined);
});

test("saving a new track creates its file whole, and the track is there at once", async () => {
  const { ctx, registry, dir } = setup({});
  const fresh = newTrack(registry, { name: "Docs", from: { kind: "blank" } });
  const result = await saveTrack(ctx, { draft: fresh.draft, token: fresh.token, moves: [], stopRunning: true, create: true });
  assert.ok("definition" in result);
  assert.equal(readFileSync(join(dir, "docs.yaml"), "utf8"), "id: docs\nname: Docs\nkey: DOCS\nsteps:\n  - id: work\n    name: Work\n    exit: human\n");
  assert.deepEqual(registry.find("docs")!.steps.map((c) => c.id), ["backlog", "work", "done"]);
  assert.equal(registry.find("docs")!.source, "file");
  assert.equal(result.definition.file, "docs.yaml");
});

test("a second track with the same name gets the next id", () => {
  const { registry } = setup();
  assert.equal(newTrack(registry, { name: "Docs", from: { kind: "blank" } }).draft.id, "docs-2");
  assert.equal(newTrack(registry, { name: "Feature", from: { kind: "blank" } }).draft.id, "feature-2");
});

test("a new track doesn't take the id of a track file that failed to load", () => {
  const { registry } = setup({ "docs.yaml": "id: docs\nname: Docs\nsteps: [{ id: a, name: A, routes: { done: nowhere } }]\n" });
  assert.equal(registry.find("docs"), undefined);
  assert.equal(newTrack(registry, { name: "Docs", from: { kind: "blank" } }).draft.id, "docs-2");
});

test("creating a track whose id was taken meanwhile fails and writes nothing", async () => {
  const { ctx, registry, dir } = setup({});
  const fresh = newTrack(registry, { name: "Docs", from: { kind: "blank" } });
  writeFileSync(join(dir, "theirs.yaml"), DOCS);
  await assert.rejects(saveTrack(ctx, { draft: fresh.draft, token: "none", moves: [], stopRunning: true, create: true }), /There's already a track with the id "docs"/);
  assert.deepEqual(readdirSync(dir).sort(), ["README.md", "theirs.yaml"]);
});

test("a new track can't take a template's id unless it's based on that template", async () => {
  const { ctx, registry, dir } = setup({});
  const fresh = newTrack(registry, { name: "Docs", from: { kind: "blank" } });
  const draft = { ...fresh.draft, id: "feature" };
  await assert.rejects(saveTrack(ctx, { draft, token: "none", moves: [], stopRunning: true, create: true }), /There's already a track with the id "feature"/);
  assert.deepEqual(readdirSync(dir), ["README.md"]);
});

const FEATURE_TEMPLATE = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
const featurePrompt = (stepId: string) => FEATURE_TEMPLATE.steps.find((c) => c.id === stepId)!.prompt!;

test("a new track from a template has the template's steps, every agent prompt inherited", () => {
  const { registry, dir } = setup({});
  const fresh = newTrack(registry, { name: "Sketch", from: { kind: "template", templateId: "feature" } });
  assert.equal(fresh.draft.id, "sketch");
  assert.equal(fresh.draft.key, "SKETCH");
  assert.equal(fresh.draft.template, "feature");
  assert.deepEqual(fresh.template, { id: "feature", name: "Feature" });
  assert.deepEqual(fresh.draft.steps.map((c) => c.id), ["define", "plan", "build", "run-tests", "review", "qa", "test", "deploy"]);
  assert.ok(fresh.draft.steps.every((c) => !c.agent || c.inherited));
  assert.equal(fresh.templatePrompts.build, featurePrompt("build"));
  assert.deepEqual(readdirSync(dir), ["README.md"]);
});

test("saved, a track from a template holds its whole structure and the template's references, and runs the template's prompts", async () => {
  const { ctx, registry, dir } = setup({});
  const fresh = newTrack(registry, { name: "Sketch", from: { kind: "template", templateId: "feature" } });
  await saveTrack(ctx, { draft: fresh.draft, token: "none", moves: [], stopRunning: true, create: true });
  const text = readFileSync(join(dir, "sketch.yaml"), "utf8");
  assert.match(text, /^template: feature$/m);
  assert.match(text, /^name: Sketch$/m);
  assert.match(text, /- id: deploy/);
  assert.match(text, /prompt: "\{prompts\.build\}"/);
  const sketch = registry.find("sketch")!;
  assert.equal(sketch.source, "customized");
  assert.equal(sketch.steps.find((c) => c.id === "build")!.prompt, featurePrompt("build"));
  assert.equal(registry.templateOf("sketch")?.id, "feature");
});

test("several tracks can be based on the same template", async () => {
  const { ctx, registry } = setup({});
  for (const name of ["Sketch", "Sketch"]) {
    const fresh = newTrack(registry, { name, from: { kind: "template", templateId: "feature" } });
    await saveTrack(ctx, { draft: fresh.draft, token: "none", moves: [], stopRunning: true, create: true });
  }
  assert.deepEqual(["feature", "sketch", "sketch-2"].map((id) => registry.definition(id)!.template?.name), ["Feature", "Feature", "Feature"]);
});

test("a copy of a customized Feature keeps your edited prompt, the inherited ones, and the template; saved, it writes the inherited one's reference", async () => {
  const mine = "id: feature\nsteps:\n  - { id: build, name: Code it, exit: auto, prompt: Mine }\n  - { id: review, name: Review, exit: auto }\n";
  const { ctx, registry, dir } = setup({ "feature.yaml": mine });
  const fresh = newTrack(registry, { name: "Feature copy", from: { kind: "copy", trackId: "feature" } });
  assert.equal(fresh.draft.id, "feature-copy");
  assert.equal(fresh.draft.key, "FEATURECOP");
  assert.equal(fresh.draft.template, "feature");
  assert.deepEqual(fresh.draft.steps.map((c) => [c.id, c.name, c.prompt === "Mine", c.inherited ?? false]), [
    ["build", "Code it", true, false],
    ["review", "Review", false, true],
  ]);
  await saveTrack(ctx, { draft: fresh.draft, token: "none", moves: [], stopRunning: true, create: true });
  const text = readFileSync(join(dir, "feature-copy.yaml"), "utf8");
  assert.match(text, /template: feature/);
  assert.equal(text.match(/prompt:/g)?.length, 2);
  assert.match(text, /\{prompts\.review\}/);
  // Its prompt is still the template's text, so it isn't "edited from template".
  assert.equal(registry.find("feature-copy")!.steps.find((c) => c.id === "review")!.inherited, true);
});

test("a customized Feature whose inherited Review quotes a missing Build still saves, and still loads", async () => {
  const { ctx, registry } = setup({ "feature.yaml": "id: feature\ncolumns:\n  - { id: review, name: Review, exit: auto }\n" });
  const before = trackDefinition(registry, ctx.store, "feature");
  const draft = { ...before.draft, steps: before.draft.steps.map((c) => (c.id === "review" ? { ...c, name: "Look" } : c)) };
  const result = await saveTrack(ctx, { draft, token: before.token, moves: [], stopRunning: true });
  assert.ok("definition" in result);
  assert.equal(registry.find("feature")!.steps.find((c) => c.id === "review")!.name, "Look");
});

test("a copy of a track based on no template copies every prompt and is based on none", () => {
  const { registry } = setup();
  const fresh = newTrack(registry, { name: "Docs again", from: { kind: "copy", trackId: "docs" } });
  assert.equal(fresh.draft.template, undefined);
  assert.equal(fresh.template, null);
  assert.deepEqual(fresh.draft.steps.map((c) => [c.id, c.prompt ?? null, c.inherited ?? false]), [
    ["draft", "Draft {task.title}", false],
    ["check", null, false],
  ]);
});

const DOOMED = `id: docs
name: Docs
key: DOCS
steps:
  - { id: build, name: Build, exit: auto, prompt: "Build {task.title}" }
  - { id: check, name: Check, exit: human }
`;

/** A docs task sitting in `stepId`, with no agent. */
function taskAt(s: ReturnType<typeof setup>, stepId: string) {
  const task = s.store.createTask({ title: "Write the guide", description: "", trackId: "docs", projectPath: "/repo", projectName: "repo" });
  return s.store.moveTask(task.id, stepId);
}

test("deleting a track notes an agent it couldn't stop on its task", async () => {
  const s = setup({ "docs.yaml": DOOMED });
  const { task } = await taskIn(s, "build");
  s.ctx.gateway.stop = async () => {
    throw new Error("spawn paseo ENOENT");
  };
  await deleteTrack(s.ctx, { trackId: "docs", token: s.definition().token, targetTrackId: "feature" });
  assert.equal(s.store.getTask(task.id).trackId, "feature");
  assert.ok(s.store.events(task.id).some((e) => e.summary === "Couldn't stop the Build agent: spawn paseo ENOENT; stop it in its session"));
});

test("deleting a track moves each task to the same step on the target, else Backlog, and Done stays Done", async () => {
  const s = setup({ "docs.yaml": DOOMED });
  const { task: building, agentId } = await taskIn(s, "build");
  const checking = taskAt(s, "check");
  const finished = s.store.createTask({ title: "Old guide", description: "", trackId: "docs", projectPath: "/repo", projectName: "repo" });
  s.store.moveTask(finished.id, "done");
  const wrapup = s.store.beginWrapup(finished.id, [{ kind: "archive-workspace" }], { state: "running" });
  s.store.updateWrapup(wrapup.id, { state: "held", detail: "1 unpushed commit" });
  assert.equal(trackDefinition(s.registry, s.store, "docs").runningAgents, 1);
  const left: string[] = [];
  const leaving = s.workflow.leaving.bind(s.workflow);
  s.workflow.leaving = async (gateway, id) => {
    left.push(id);
    await leaving(gateway, id);
  };

  const result = await deleteTrack(s.ctx, { trackId: "docs", token: s.definition().token, targetTrackId: "feature" });
  assert.deepEqual(result, { deleted: { tasks: 3, agents: 1 } });
  assert.deepEqual([building, checking, finished].map((t) => [s.store.getTask(t.id).trackId, s.store.getTask(t.id).stepId]), [
    ["feature", "build"],
    ["feature", "backlog"],
    ["feature", "done"],
  ]);
  assert.equal(s.store.getTask(finished.id).wrapup?.state, "held", "Done stays Done, with its list as it was");
  assert.deepEqual(left, [building.id, checking.id], "a script or hook still running stops as on any move; Done isn't left");
  assert.deepEqual(s.stopped, [agentId]);
  assert.equal(s.store.events(building.id)[0]!.summary, "Moved by you: Docs · Build → Feature · Build (track deleted)");
  const number = building.key.replace("DOCS-", "");
  assert.equal(s.store.getTask(building.id).key, `FEAT-${number}`);
  assert.equal(s.store.findTask(`DOCS-${number}`)!.id, building.id);
  assert.ok(!existsSync(join(s.dir, "docs.yaml")));
  assert.equal(s.registry.find("docs"), undefined);
});

test("deleting is refused for the last track, a target that isn't another track, and a stale token", async () => {
  const s = setup({ "docs.yaml": DOOMED });
  const token = s.definition().token;
  await assert.rejects(deleteTrack(s.ctx, { trackId: "docs", token, targetTrackId: "docs" }), /another track/);
  await assert.rejects(deleteTrack(s.ctx, { trackId: "docs", token, targetTrackId: "nope" }), /another track/);
  await assert.rejects(deleteTrack(s.ctx, { trackId: "nope", token, targetTrackId: "feature" }), /Unknown track/);
  assert.ok("conflict" in (await deleteTrack(s.ctx, { trackId: "docs", token: "none", targetTrackId: "feature" })));
  assert.ok(existsSync(join(s.dir, "docs.yaml")));

  const alone = setup({ ".deleted-tracks.json": '{ "deleted": ["feature", "bugfix", "quick"] }' });
  await assert.rejects(deleteTrack(alone.ctx, { trackId: "research", token: "none", targetTrackId: "research" }), /last track/);
  assert.ok(alone.registry.find("research"));
});

test("a running deploy on one of the track's tasks stops the delete before anything moves", async () => {
  const s = setup({ "docs.yaml": DOOMED });
  const { task: building } = await taskIn(s, "build");
  const checking = taskAt(s, "check");
  s.store.beginDeploy({ taskId: checking.id, kind: "deploy", command: "./deploy.sh", env: [], deadline: 0, timeoutMinutes: 15, summary: "Deploy started" });
  await assert.rejects(deleteTrack(s.ctx, { trackId: "docs", token: s.definition().token, targetTrackId: "feature" }), /DOCS-2: Deploy running\. Wait for its result, or stop the deploy\. Then delete the track\./);
  assert.equal(s.store.getTask(building.id).trackId, "docs");
  assert.deepEqual(s.stopped, []);
  assert.ok(existsSync(join(s.dir, "docs.yaml")));
});

test("deleting a built-in you never customized keeps it gone after a restart", async () => {
  const s = setup({});
  const result = await deleteTrack(s.ctx, { trackId: "research", token: "none", targetTrackId: "feature" });
  assert.ok("deleted" in result);
  assert.equal(new TrackRegistry(s.dir).find("research"), undefined);
});

test("after Feature is deleted, a track from the Feature template takes back its id and key", async () => {
  const s = setup({});
  await deleteTrack(s.ctx, { trackId: "feature", token: "none", targetTrackId: "quick" });
  const fresh = newTrack(s.registry, { name: "Feature", from: { kind: "template", templateId: "feature" } });
  assert.deepEqual([fresh.draft.id, fresh.draft.key, fresh.draft.template], ["feature", "FEAT", "feature"]);
  await saveTrack(s.ctx, { draft: fresh.draft, token: "none", moves: [], stopRunning: true, create: true });
  assert.equal(s.registry.find("feature")!.source, "customized");
  // A blank track named Feature still doesn't get the template's id.
  assert.equal(newTrack(s.registry, { name: "Feature", from: { kind: "blank" } }).draft.id, "feature-2");
});

test("a blank track can't take the id of a deleted built-in", async () => {
  const s = setup({});
  await deleteTrack(s.ctx, { trackId: "feature", token: "none", targetTrackId: "quick" });
  const fresh = newTrack(s.registry, { name: "Docs", from: { kind: "blank" } });
  await assert.rejects(saveTrack(s.ctx, { draft: { ...fresh.draft, id: "feature" }, token: "none", moves: [], stopRunning: true, create: true }), /template's id/);
});

const HOOKED = `id: docs
name: Docs
steps:
  - id: draft
    name: Draft
    exit: auto
    prompt: Draft it
  - id: check
    name: Check
    exit: human
    before:
      - agent: Proofreader
        prompt: Proofread {outcome.draft}
`;

test("a copy of a track keeps the hooks its file defines", async () => {
  const { ctx, registry } = setup({ "docs.yaml": HOOKED });
  const fresh = newTrack(registry, { name: "Docs copy", from: { kind: "copy", trackId: "docs" } });
  await saveTrack(ctx, { draft: fresh.draft, token: "none", moves: [], stopRunning: true, create: true, copyOf: "docs" });
  const check = registry.find("docs-copy")!.steps.find((c) => c.id === "check")!;
  assert.deepEqual(check.before, [{ kind: "agent", name: "Proofreader", prompt: "Proofread {outcome.draft}" }]);
  assert.equal(registry.find("docs-copy")!.name, "Docs copy");
});

test("the YAML of an unsaved copy starts from the copied track's file, as Save does", async () => {
  const { ctx, registry, dir } = setup({ "docs.yaml": HOOKED });
  const fresh = newTrack(registry, { name: "Docs copy", from: { kind: "copy", trackId: "docs" } });
  const shown = renderTrack(registry, fresh.draft, "docs");
  assert.ok(shown.includes("Proofread {outcome.draft}"));
  await saveTrack(ctx, { draft: fresh.draft, token: "none", moves: [], stopRunning: true, create: true, copyOf: "docs" });
  assert.equal(readFileSync(join(dir, "docs-copy.yaml"), "utf8"), shown);
});

test("Done's actions edited in the editor are saved to the file and loaded back", async () => {
  const { ctx, definition, registry } = setup();
  const before = definition();
  assert.deepEqual(before.draft.done, [{ kind: "archive-workspace" }]);
  const draft: TrackDraft = { ...before.draft, done: [{ kind: "command", name: "Notes", command: "make notes", timeoutMinutes: 5 }, { kind: "archive-sessions" }] };
  const result = await saveTrack(ctx, { draft, token: before.token, moves: [], stopRunning: true });
  assert.ok("definition" in result);
  assert.deepEqual(registry.find("docs")!.done, draft.done);
  assert.deepEqual(result.definition.draft.done, draft.done);
});

test("a Done script's optional, confirm and main checkout, sent through tracks.save, are saved and loaded back", async () => {
  const { ctx, definition, registry } = setup();
  const before = definition();
  const done = [{ kind: "command" as const, name: "Ship", command: "make ship", timeoutMinutes: 5, optional: true as const, confirm: true as const, inProject: true as const }, { kind: "archive-sessions" as const }];
  const input = tracksSaveRpc.input.parse({ draft: { ...before.draft, done }, token: before.token });
  const result = await saveTrack(ctx, input);
  assert.ok("definition" in result);
  assert.deepEqual(registry.find("docs")!.done, done);
});

test("a save whose Done actions are out of order is refused with the problem", async () => {
  const { ctx, definition } = setup();
  const before = definition();
  const draft: TrackDraft = { ...before.draft, done: [{ kind: "archive-workspace" }, { kind: "command", command: "make notes", timeoutMinutes: 5 }] };
  await assert.rejects(saveTrack(ctx, { draft, token: before.token, moves: [], stopRunning: true }), /Command needs the worktree, so it must come before Archive the workspace/);
});

test("the editor previews a draft's Done agent action for one of the track's tasks", async () => {
  const { ctx, definition, store } = setup();
  const task = store.createTask({ title: "Guide", description: "", trackId: "docs", projectPath: "/repo", projectName: "repo" });
  const draft: TrackDraft = { ...definition().draft, done: [{ kind: "agent", name: "Retro", prompt: "Retro for {task.key}: {task.title}" }, { kind: "archive-workspace" }] };
  const prompt = await previewTrack(ctx, { draft, target: { doneAction: 0 }, taskId: task.id });
  assert.match(prompt, new RegExp(`^Retro for ${task.key}: Guide\\n`));
});

test("the editor previews a step hook agent's prompt from the draft, with what its done lets go ahead", async () => {
  const { ctx, definition, store } = setup();
  const task = store.createTask({ title: "Guide", description: "", trackId: "docs", projectPath: "/repo", projectName: "repo" });
  const base = definition().draft;
  const steps = base.steps.map((c) => (c.id === "check" ? { ...c, before: [{ kind: "agent" as const, name: "Proofread", prompt: "Proofread {task.title}" }, { kind: "script" as const, name: "lint", command: "lint" }] } : c));
  const prompt = await previewTrack(ctx, { draft: { ...base, steps }, target: { stepId: "check", hook: 0 }, taskId: task.id });
  assert.match(prompt, /^Proofread Guide\n/);
  assert.match(prompt, /Check go on to its next hook/);
});

test("a marked preview tells the filled values apart, for the editor to tint", async () => {
  const { ctx, definition, store } = setup();
  const task = store.createTask({ title: "Guide", description: "", trackId: "docs", projectPath: "/repo", projectName: "repo" });
  const draft: TrackDraft = { ...definition().draft, done: [{ kind: "agent", name: "Retro", prompt: "Retro for {task.title}" }, { kind: "archive-workspace" }] };
  const parts = promptParts(await previewTrack(ctx, { draft, target: { doneAction: 0 }, taskId: task.id, mark: true }));
  assert.deepEqual(parts.slice(0, 2), [{ text: "Retro for " }, { text: "Guide", placeholder: "{task.title}" }]);
});

test("a copy keeps the Done before hooks of the track it copies, and a blank track gets the default list", async () => {
  const withDone = DOCS + "  - id: done\n    before:\n      - script: make notes\n        name: Notes\n      - builtin: archive-sessions\n";
  const { ctx, registry } = setup({ "docs.yaml": withDone });
  const copy = newTrack(registry, { name: "Docs copy", from: { kind: "copy", trackId: "docs" } });
  await saveTrack(ctx, { draft: copy.draft, token: "none", moves: [], stopRunning: true, create: true, copyOf: "docs" });
  assert.deepEqual(registry.find(copy.draft.id)!.done, [{ kind: "command", name: "Notes", command: "make notes", timeoutMinutes: 15 }, { kind: "archive-sessions" }]);
  const blank = newTrack(registry, { name: "Fresh", from: { kind: "blank" } });
  assert.deepEqual(blank.draft.done, [{ kind: "archive-workspace" }]);
});
