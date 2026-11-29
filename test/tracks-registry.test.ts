import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { createHash } from "node:crypto";
import { TrackRegistry } from "../server/tracks-registry.ts";
import { parseTrack } from "../shared/track-schema.ts";
import { tracksListRpc } from "../shared/rpc.ts";
import { MERGES_CLEANLY_HOOK, trackView, type PromptedTrack } from "../shared/tracks.ts";
import { BUILTIN_PROMPTED_TRACKS, BUILTIN_TRACKS } from "./fixtures/templates.ts";

function dir() {
  return mkdtempSync(join(tmpdir(), "tracks-"));
}

test("starts with the built-ins and writes a README", () => {
  const d = dir();
  const registry = new TrackRegistry(d);
  assert.deepEqual(registry.list().map((t) => t.id), ["feature", "quick", "research"]);
  assert.ok(existsSync(join(d, "README.md")));
});

test("adds user tracks, overrides built-ins, and reports broken files", () => {
  const d = dir();
  writeFileSync(join(d, "bug.yaml"), "id: bug\nname: Bug\ncolumns:\n  - { id: fix, name: Fix, prompt: Fix it, exit: approve }\n");
  writeFileSync(join(d, "quick.yaml"), "id: quick\nname: My quick\ncolumns:\n  - { id: build, name: Build, prompt: Do it, exit: auto }\n");
  writeFileSync(join(d, "broken.yml"), "id: broken\nname: Broken\ncolumns: [{ id: a, name: A, routes: { done: nowhere } }]\n");
  const registry = new TrackRegistry(d);
  assert.deepEqual(registry.list().map((t) => t.id), ["feature", "quick", "research", "bug"]);
  assert.equal(registry.find("quick")!.name, "My quick");
  assert.deepEqual(registry.errors().map((e) => e.file), ["broken.yml"]);
  assert.match(registry.errors()[0]!.error, /isn't a step/);
  assert.equal(registry.errors()[0]!.id, "broken");
});

test("loads a file listing steps:, and reports one with both steps: and columns: as not loaded", () => {
  const d = dir();
  writeFileSync(join(d, "bug.yaml"), "id: bug\nname: Bug\nsteps:\n  - { id: fix, name: Fix, prompt: Fix it, exit: approve }\n");
  writeFileSync(join(d, "both.yaml"), "id: both\nname: Both\nsteps:\n  - { id: fix, name: Fix, prompt: Fix it }\ncolumns:\n  - { id: fix, name: Fix, prompt: Fix it }\n");
  const registry = new TrackRegistry(d);
  assert.deepEqual(registry.find("bug")!.steps.map((c) => c.id), ["backlog", "fix", "done"]);
  assert.equal(registry.find("both"), undefined);
  assert.deepEqual(registry.errors().map((e) => [e.file, e.error]), [["both.yaml", "a track lists its steps under steps: or columns:, not both"]]);
});

test("picks up edits without a restart", () => {
  const d = dir();
  const file = join(d, "bug.yaml");
  writeFileSync(file, "id: bug\nname: Bug\ncolumns:\n  - { id: fix, name: Fix, prompt: x }\n");
  const registry = new TrackRegistry(d);
  assert.equal(registry.find("bug")!.name, "Bug");
  writeFileSync(file, "id: bug\nname: Bugs\ncolumns:\n  - { id: fix, name: Fix, prompt: x }\n");
  const later = new Date(Date.now() + 5000);
  utimesSync(file, later, later);
  assert.equal(registry.find("bug")!.name, "Bugs");
});

test("the README names bugfix as replaceable and its example track parses without shadowing a built-in", () => {
  const d = dir();
  new TrackRegistry(d);
  const readme = readFileSync(join(d, "README.md"), "utf8");
  assert.match(readme, /\(feature,\nbugfix, quick, research, spike, dependabot\)/);
  assert.doesNotMatch(readme, /id: bugfix/);
  // Each indented block is one example file.
  const examples: string[] = [];
  let inBlock = false;
  for (const line of readme.split("\n")) {
    // Blank lines inside a block (a prompt's paragraphs) belong to it.
    const indented: boolean = line.startsWith("    ") || (inBlock && line === "");
    if (indented && !inBlock) examples.push("");
    if (indented) examples[examples.length - 1] += `${line.slice(4)}\n`;
    inBlock = indented;
  }
  assert.equal(examples.length, 3);
  for (const example of examples) assert.match(example, /^steps:$/m, "the examples list steps:, the current key");
  const [customized, full, ci] = examples.map((text) => parse(text) as { id: string });
  assert.deepEqual(parseTrack(ci).steps.find((c) => c.id === "tests")?.script, { command: "npm test" }, "the script step example parses");
  const builtin = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === customized!.id);
  assert.ok(builtin, "the first example customizes a built-in");
  assert.ok(parseTrack(customized, { template: builtin }).steps.every((c) => !c.agent || c.inherited));
  const track = parseTrack(full);
  assert.ok(!BUILTIN_TRACKS.some((t) => t.id === track.id), `${track.id} shadows a built-in`);
});

// Bug fix is a template outside the starting set: its file alone puts the track on the board.
test("a user bugfix.yaml brings the Bug fix track, which a new tracker doesn't start with", () => {
  const d = dir();
  writeFileSync(join(d, "bugfix.yaml"), "id: bugfix\nname: My bugs\ncolumns:\n  - { id: reproduce, name: Reproduce, prompt: Reproduce it, exit: approve }\n");
  const registry = new TrackRegistry(d);
  assert.equal(registry.find("bugfix")!.name, "My bugs");
  assert.deepEqual(registry.list().map((t) => t.id), ["feature", "quick", "research", "bugfix"]);
  assert.equal(new TrackRegistry(dir()).find("bugfix"), undefined);
});

test("an outdated README is replaced; the current one documents Done's before hooks, and no removed keys or placeholders", () => {
  const d = dir();
  writeFileSync(join(d, "README.md"), "# Tracks\n\nAn older version.\n");
  new TrackRegistry(d);
  const readme = readFileSync(join(d, "README.md"), "utf8");
  assert.match(readme, /- id: done[^\n]*\n\s+before:/);
  for (const key of ["agent: ", "script: ", "builtin: archive-workspace", "builtin: archive-sessions", "builtin: delete-branch", "minutes: "]) assert.ok(readme.includes(key), key);
  assert.doesNotMatch(readme, /actions:/);
  assert.doesNotMatch(readme, /cleanup:|\{qa\./);
  assert.doesNotMatch(readme, /An older version/);
});

test("a track file's Done actions are loaded, and tracks.list sends them without prompts or commands", () => {
  const d = dir();
  writeFileSync(
    join(d, "docs.yaml"),
    "id: docs\nname: Docs\ncolumns:\n  - { id: draft, name: Draft, prompt: Draft it, exit: approve }\n  - id: done\n    before:\n      - agent: Retro\n        prompt: Write a retro\n      - script: make notes\n      - builtin: archive-workspace\n",
  );
  const registry = new TrackRegistry(d);
  assert.deepEqual(registry.errors(), []);
  assert.deepEqual(registry.find("docs")!.done, [
    { kind: "agent", name: "Retro", prompt: "Write a retro" },
    { kind: "command", command: "make notes", timeoutMinutes: 15 },
    { kind: "archive-workspace" },
  ]);
  const listed = tracksListRpc.output.parse({ tracks: registry.list().map(trackView), errors: [], templates: [] });
  const docs = listed.tracks.find((t) => t.id === "docs")!;
  assert.deepEqual(docs.done, [{ kind: "agent", name: "Retro" }, { kind: "command", timeoutMinutes: 15 }, { kind: "archive-workspace" }]);
  assert.ok(!JSON.stringify(listed).includes("make notes"));
  assert.ok(!JSON.stringify(listed).includes("Write a retro"));
});

test("tracks.list sends a user track's steps without their prompts", () => {
  const d = dir();
  const longPrompt = "Draft this documentation change. ".repeat(200);
  writeFileSync(
    join(d, "docs.yaml"),
    `id: docs\nname: Docs\ncolumns:\n  - id: draft\n    name: Draft\n    exit: approve\n    prompt: "${longPrompt}"\n  - { id: check, name: Check, exit: human, changes: draft }\n`,
  );
  const registry = new TrackRegistry(d);
  assert.equal(registry.find("docs")!.steps[1]!.prompt, longPrompt);
  const reply = tracksListRpc.output.parse({ tracks: registry.list().map(trackView), errors: [], templates: [] });
  const docs = reply.tracks.find((t) => t.id === "docs")!;
  assert.deepEqual(docs.steps, [
    { id: "backlog", name: "Backlog", agent: false },
    { id: "draft", name: "Draft", exit: "approve", agent: true },
    { id: "check", name: "Check", exit: "human", changes: "draft", agent: false },
    { id: "done", name: "Done", agent: false },
  ]);
  assert.ok(!JSON.stringify(reply).includes("Draft this documentation change"));
  assert.ok(!JSON.stringify(reply).includes('"prompt"'));
});

test("a track view that still carries a prompt fails the tracks.list schema", () => {
  const view = trackView(new TrackRegistry(dir()).find("quick")!);
  const leaked = { ...view, steps: view.steps.map((c) => (c.agent ? { ...c, prompt: "Make this change." } : c)) };
  assert.ok(tracksListRpc.output.safeParse({ tracks: [view], errors: [], templates: [] }).success);
  assert.ok(!tracksListRpc.output.safeParse({ tracks: [leaked], errors: [], templates: [] }).success);
});

test("a feature.yaml without prompts is a customized track: its agent steps run the built-in prompts", () => {
  const d = dir();
  writeFileSync(join(d, "feature.yaml"), "id: feature\ncolumns:\n  - { id: build, name: Code it, exit: auto }\n  - { id: review, name: Review, exit: auto }\n");
  const registry = new TrackRegistry(d);
  const builtin = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  const feature = registry.find("feature")!;
  assert.equal(feature.source, "customized");
  assert.equal(feature.name, "Feature");
  assert.deepEqual(feature.steps.map((c) => c.id), ["backlog", "build", "review", "done"]);
  assert.equal(feature.steps[1]!.prompt, builtin.steps.find((c) => c.id === "build")!.prompt);
  assert.deepEqual(registry.errors(), []);
});

test("each track says where it comes from", () => {
  const d = dir();
  writeFileSync(join(d, "docs.yaml"), "id: docs\nname: Docs\ncolumns:\n  - { id: draft, name: Draft, prompt: Draft it }\n");
  const registry = new TrackRegistry(d);
  assert.deepEqual(registry.list().map((t) => [t.id, t.source]), [
    ["feature", "builtin"],
    ["quick", "builtin"],
    ["research", "builtin"],
    ["docs", "file"],
  ]);
});

test("a built-in's definition has its working steps with every prompt inherited, and no file", () => {
  const registry = new TrackRegistry(dir());
  const definition = registry.definition("quick")!;
  assert.equal(definition.source, "builtin");
  assert.equal(definition.file, null);
  assert.equal(definition.token, "none");
  assert.equal(definition.fileError, null);
  assert.deepEqual(definition.draft.steps.map((c) => [c.id, c.inherited ?? false]), [["build", true], ["review", true], ["qa", true], ["test", false], ["deploy", false]]);
  assert.deepEqual(definition.draft.steps[0], { id: "build", name: "Build", exit: "auto", agent: true, prompt: "{prompts.quick-build}", inherited: true });
  assert.equal(registry.definition("nope"), null);
});

test("a customized track's definition names its file, with a token of the file's bytes", () => {
  const d = dir();
  const text = "id: feature\ncolumns:\n  - { id: build, name: Code it, exit: auto, prompt: Mine }\n  - { id: review, name: Review, exit: auto }\n";
  writeFileSync(join(d, "my-feature.yaml"), text);
  const definition = new TrackRegistry(d).definition("feature")!;
  assert.equal(definition.source, "customized");
  assert.equal(definition.file, "my-feature.yaml");
  assert.equal(definition.token, createHash("sha256").update(text).digest("hex"));
  assert.deepEqual(definition.draft.steps.map((c) => [c.id, c.prompt === "Mine", c.inherited ?? false]), [
    ["build", true, false],
    ["review", false, true],
  ]);
});

test("a track file that fails to load shows the built-in it would customize, with the file's error", () => {
  const d = dir();
  writeFileSync(join(d, "feature.yaml"), "id: feature\ncolumns:\n  - { id: build, name: Build, routes: { done: nowhere } }\n");
  const definition = new TrackRegistry(d).definition("feature")!;
  assert.equal(definition.source, "builtin");
  assert.equal(definition.file, "feature.yaml");
  assert.match(definition.fileError!, /isn't a step/);
  assert.notEqual(definition.token, "none");
});

test("the README documents the deploy step", () => {
  const d = dir();
  new TrackRegistry(d);
  const readme = readFileSync(join(d, "README.md"), "utf8");
  // deploy: true is an old format the code still reads; a first release's README needn't teach it.
  assert.doesNotMatch(readme, /deploy: true/);
  assert.match(readme, /\.paseo\/multitrack\.yaml/);
});

test("tracks.list sends Deploy as an optional human step with its two hooks, without the agent's prompt", () => {
  const registry = new TrackRegistry(dir());
  const reply = tracksListRpc.output.parse({ tracks: registry.list().map(trackView), errors: [], templates: [] });
  const deploy = reply.tracks.find((t) => t.id === "feature")!.steps.find((c) => c.id === "deploy");
  assert.deepEqual(deploy, {
    id: "deploy",
    name: "Deploy",
    exit: "human",
    agent: false,
    optional: true,
    changes: "build",
    before: [
      { kind: "agent", name: "Deploy plan", optional: true },
      { kind: "script", name: "Deploy", command: "{commands.deploy}", optional: true, inProject: true, confirm: true },
    ],
  });
});

const FEATURE = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
const featurePrompt = (stepId: string) => FEATURE.steps.find((c) => c.id === stepId)!.prompt!;

test("a file naming a template inherits its prompts for steps with the template's ids, and nothing else", () => {
  const d = dir();
  writeFileSync(join(d, "docs.yaml"), "id: docs\nname: Docs\ntemplate: feature\ncolumns:\n  - { id: build, name: Code it, exit: auto }\n  - { id: check, name: Check, exit: human }\n");
  const registry = new TrackRegistry(d);
  const docs = registry.find("docs")!;
  assert.deepEqual(registry.errors(), []);
  assert.equal(docs.source, "customized");
  assert.equal(docs.template, "feature");
  // Its settings and steps are its own: Feature's key and its other steps don't come along.
  assert.equal(docs.key, undefined);
  assert.equal(docs.description, "");
  assert.deepEqual(docs.steps.map((c) => c.id), ["backlog", "build", "check", "done"]);
  assert.deepEqual([docs.steps[1]!.prompt, docs.steps[1]!.inherited], [featurePrompt("build"), true]);
  assert.equal(registry.templateOf("docs")?.id, "feature");
});

test("a template's id without template: is still based on that template, filled from it", () => {
  const d = dir();
  writeFileSync(join(d, "feature.yaml"), "id: feature\ncolumns:\n  - { id: build, name: Code it, exit: auto }\n");
  const registry = new TrackRegistry(d);
  assert.equal(registry.templateOf("feature")?.id, "feature");
  assert.equal(registry.find("feature")!.template, "feature");
  assert.equal(registry.find("feature")!.key, "FEAT");
  assert.equal(registry.templateOf("quick")?.id, "quick");
});

test("a track file of your own, naming no template, is based on none", () => {
  const d = dir();
  writeFileSync(join(d, "docs.yaml"), "id: docs\nname: Docs\ncolumns:\n  - { id: build, name: Build, exit: auto, prompt: Mine }\n");
  const registry = new TrackRegistry(d);
  assert.equal(registry.templateOf("docs"), undefined);
  assert.equal(registry.find("docs")!.template, undefined);
  assert.deepEqual(registry.definition("docs")!.template, null);
  assert.deepEqual(registry.definition("docs")!.templatePrompts, {});
});

test("a file naming a template the plugin doesn't have is a track error", () => {
  const d = dir();
  writeFileSync(join(d, "docs.yaml"), "id: docs\nname: Docs\ntemplate: nope\ncolumns:\n  - { id: build, name: Build, exit: human }\n");
  const registry = new TrackRegistry(d);
  assert.equal(registry.find("docs"), undefined);
  assert.deepEqual(registry.errors().map((e) => e.file), ["docs.yaml"]);
  assert.match(registry.errors()[0]!.error, /based on template "nope", which this plugin no longer has/);
});

test("the definition and tracks.list say which template a track is based on", () => {
  const d = dir();
  writeFileSync(join(d, "docs.yaml"), "id: docs\nname: Docs\ntemplate: feature\ncolumns:\n  - { id: build, name: Code it, exit: auto }\n");
  writeFileSync(join(d, "quick.yaml"), "id: quick\ncolumns:\n  - { id: build, name: Ship, exit: approve }\n");
  const registry = new TrackRegistry(d);
  assert.deepEqual(registry.definition("docs")!.template, { id: "feature", name: "Feature" });
  assert.deepEqual(registry.definition("feature")!.template, { id: "feature", name: "Feature" });
  assert.deepEqual(registry.definition("quick")!.template, { id: "quick", name: "Quick fix" });
  assert.equal(registry.definition("docs")!.templatePrompts.build, featurePrompt("build"));
  assert.equal(registry.definition("docs")!.draft.template, "feature");
  const reply = tracksListRpc.output.parse({ tracks: registry.list().map(trackView), errors: [], templates: [] });
  assert.deepEqual(reply.tracks.map((t) => [t.id, t.template]), [
    ["feature", "feature"],
    ["quick", "quick"],
    ["research", "research"],
    ["docs", "feature"],
  ]);
});

test("the README says how a file names its template", () => {
  const d = dir();
  new TrackRegistry(d);
  const readme = readFileSync(join(d, "README.md"), "utf8");
  assert.match(readme, /template: feature/);
  assert.match(readme, /no longer has/);
});

test("the registry offers every template, with its name and description, and its steps without prompts", () => {
  const registry = new TrackRegistry(dir());
  assert.deepEqual(registry.templates().map(({ id, name, description }) => ({ id, name, description })), [
    { id: "feature", name: "Feature", description: "Define, plan, build, review and test a feature." },
    { id: "bugfix", name: "Bug fix", description: "Diagnose, fix, review and test a bug." },
    { id: "quick", name: "Quick fix", description: "Small change: build, review, test and deploy." },
    { id: "research", name: "Research", description: "Investigate a question and reach a decision. No code changes." },
    { id: "spike", name: "Spike", description: "Explore whether an idea is feasible, with a working prototype. You decide what comes next." },
    { id: "dependabot", name: "Dependabot", description: "Wait for CI, fix it if red, judge what the bump changes here, try it running, and merge Dependabot PRs on its own when safe." },
  ]);
  const feature = registry.templates()[0]!;
  assert.ok(tracksListRpc.output.shape.templates.safeParse(registry.templates()).success, "strict views: no prompt goes with them");
  assert.deepEqual(feature.steps.map((c) => c.id), ["backlog", "define", "plan", "build", "run-tests", "review", "qa", "test", "deploy", "done"]);
});

test("deleting a built-in you never customized is remembered, also by the next registry on the folder", () => {
  const d = dir();
  const registry = new TrackRegistry(d);
  assert.equal(registry.delete("research", "none"), "ok");
  assert.deepEqual(registry.list().map((t) => t.id), ["feature", "quick"]);
  assert.deepEqual(JSON.parse(readFileSync(join(d, ".deleted-tracks.json"), "utf8")), { deleted: ["research"] });
  assert.deepEqual(new TrackRegistry(d).list().map((t) => t.id), ["feature", "quick"]);
});

test("deleting a customized built-in removes its file and it stays gone, until a file brings it back", () => {
  const d = dir();
  writeFileSync(join(d, "feature.yaml"), "id: feature\nname: Mine\n");
  const registry = new TrackRegistry(d);
  assert.equal(registry.delete("feature", registry.definition("feature")!.token), "ok");
  assert.ok(!existsSync(join(d, "feature.yaml")));
  assert.equal(registry.find("feature"), undefined);
  assert.equal(new TrackRegistry(d).find("feature"), undefined);
  writeFileSync(join(d, "feature.yaml"), "id: feature\n");
  assert.equal(registry.find("feature")!.source, "customized");
});

test("deleting a track of your own removes its file and remembers nothing", () => {
  const d = dir();
  writeFileSync(join(d, "docs.yaml"), "id: docs\nname: Docs\ncolumns:\n  - { id: work, name: Work, exit: human }\n");
  const registry = new TrackRegistry(d);
  assert.equal(registry.delete("docs", registry.definition("docs")!.token), "ok");
  assert.equal(registry.find("docs"), undefined);
  assert.ok(!existsSync(join(d, ".deleted-tracks.json")));
});

test("a stale token stops a delete", () => {
  const d = dir();
  writeFileSync(join(d, "docs.yaml"), "id: docs\nname: Docs\ncolumns:\n  - { id: work, name: Work, exit: human }\n");
  const registry = new TrackRegistry(d);
  assert.equal(registry.delete("docs", "none"), "conflict");
  assert.ok(existsSync(join(d, "docs.yaml")));
});

test("an unreadable list of deleted tracks is a track error and deletes nothing", () => {
  const d = dir();
  writeFileSync(join(d, ".deleted-tracks.json"), "{ not json");
  const registry = new TrackRegistry(d);
  assert.deepEqual(registry.list().map((t) => t.id), ["feature", "quick", "research"]);
  assert.deepEqual(registry.errors().map((e) => e.file), [".deleted-tracks.json"]);
});

test("removing an id from the list of deleted tracks by hand brings the built-in back", () => {
  const d = dir();
  const registry = new TrackRegistry(d);
  registry.delete("research", "none");
  writeFileSync(join(d, ".deleted-tracks.json"), '{ "deleted": [] }\n');
  const later = new Date(Date.now() + 5000);
  utimesSync(join(d, ".deleted-tracks.json"), later, later);
  assert.ok(registry.find("research"));
});

test("the README explains the starting set and how to bring a deleted built-in back", () => {
  const d = dir();
  new TrackRegistry(d);
  const readme = readFileSync(join(d, "README.md"), "utf8");
  assert.match(readme, /\.deleted-tracks\.json/);
  assert.match(readme, /starts with/);
});

test("a track based on a template under another id inherits the template's QA step like its other prompts", () => {
  const d = dir();
  writeFileSync(join(d, "spike.yaml"), "id: spike\nname: Spike\ntemplate: feature\ncolumns:\n  - { id: build, name: Build, exit: auto }\n  - { id: qa, name: QA, exit: auto, optional: true }\n  - { id: test, name: Check, exit: human, changes: build }\n");
  const track = new TrackRegistry(d).find("spike")!;
  assert.equal(track.steps.find((c) => c.id === "qa")!.prompt, FEATURE.steps.find((c) => c.id === "qa")!.prompt);
  assert.deepEqual(track.steps.find((c) => c.id === "test")!.before, [MERGES_CLEANLY_HOOK], "a test step with no before inherits Merges cleanly");
});

test("the README says script hooks run in any working step's before, with their keys and {hooks}", () => {
  const d = dir();
  new TrackRegistry(d);
  const readme = readFileSync(join(d, "README.md"), "utf8");
  assert.doesNotMatch(readme, /run only in Done's before for now/);
  assert.doesNotMatch(readme, /Each is an agent with\s+a name and a prompt/);
  assert.doesNotMatch(readme, /which agents can't edit/);
  assert.doesNotMatch(readme, /\(claude or codex\)/);
  for (const key of ["script: ", "minutes: ", "name: ", "optional: true", "{hooks}"]) assert.ok(readme.includes(key), key);
});

test("a customized feature.yaml whose Tests & QA lists no before inherits Merges cleanly; with before: [] it's the same track as before FEAT-426", () => {
  const file = (before: string) => `id: feature\ncolumns:\n  - { id: build, name: Build, exit: auto }\n  - { id: review, name: Review, exit: auto, routes: { issues: build } }\n  - { id: test, name: Tests & QA, exit: human, changes: build${before} }\n`;
  const load = (text: string) => {
    const d = dir();
    writeFileSync(join(d, "feature.yaml"), text);
    return new TrackRegistry(d).find("feature")!;
  };
  assert.deepEqual(load(file("")).steps.find((c) => c.id === "test")!.before, [MERGES_CLEANLY_HOOK]);
  const protectedTrack = load(file(", before: []"));
  assert.deepEqual(protectedTrack.steps.find((c) => c.id === "test")!.before, []);
  // Today's template without the new pieces: no Run tests, and no hook on Tests & QA.
  const before426: PromptedTrack = {
    ...FEATURE,
    steps: FEATURE.steps.filter((c) => c.id !== "run-tests").map(({ before, ...c }) => (c.id === "test" ? c : { ...c, ...(before ? { before } : {}) })),
  };
  const protectedFile = parse(file(", before: []"));
  assert.deepEqual(parseTrack(protectedFile, { template: FEATURE }), parseTrack(protectedFile, { template: before426 }));
});

test("the README names Feature's Run tests and Merges cleanly, and how a customized feature.yaml keeps the hook out", () => {
  const d = dir();
  new TrackRegistry(d);
  const readme = readFileSync(join(d, "README.md"), "utf8");
  for (const needed of ["Run tests", "Merges cleanly", "before: []"]) assert.ok(readme.includes(needed), needed);
  assert.match(readme, /customized\s+feature\.yaml whose Tests & QA lists no before inherits it: add before: \[\]/);
});
