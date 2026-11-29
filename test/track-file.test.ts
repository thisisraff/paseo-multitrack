import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import { writeTrackFile } from "../server/track-file.ts";
import { BUILTIN_PROMPTED_TRACKS, BUILTIN_TRACKS } from "./fixtures/templates.ts";
import { addHook, blankDraft, draftOf, setStepField, moveHook, removeHook, resetHookPrompt, setHook, setHookPrompt, type TrackDraft } from "../shared/track-draft.ts";
import type { AgentSettings } from "../shared/agent-settings.ts";
import { checkTrack, parseTrack } from "../shared/track-schema.ts";
import { MERGES_CLEANLY_HOOK, findStep, type PromptedTrack } from "../shared/tracks.ts";
import { hookActions } from "../shared/done-actions.ts";

const DOCS = `# Docs track, hand-written.
id: docs
name: Docs change
description: Draft, revise, proofread.
key: DOC # short keys
steps:
  # The first draft.
  - id: draft
    name: Draft
    exit: approve
    prompt: |
      Draft this documentation change.

      # {task.key} {task.title}
  # Apply the approved draft.
  - id: revise
    name: Revise
    exit: auto
    continues: draft
    prompt: "Apply the approved draft. Draft: {outcome.draft}"
  - { id: check, name: Check, exit: human, changes: revise }
# Ask me before adding steps.
`;

const builtinFeature = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
/** The draft as it loads once saved: Save writes every step's prompt, so none inherits any more. */
/** Feature as a template with a QA hook on Tests & QA, as the built-in had before QA became a step. */
const hookedFeature: PromptedTrack = {
  ...builtinFeature,
  steps: builtinFeature.steps.map((c) => (c.id === "test" ? { ...c, before: [{ kind: "agent", name: "QA", prompt: "Record {outcome.build}" }] } : c)),
};

function draftFrom(text: string, builtin?: PromptedTrack): TrackDraft {
  return draftOf({ ...parseTrack(parse(text), { template: builtin }), source: builtin ? "customized" : "file" });
}

/** The draft with `stepId` changed by `patch`. */
function withStep(draft: TrackDraft, stepId: string, patch: Partial<TrackDraft["steps"][number]>): TrackDraft {
  return { ...draft, steps: draft.steps.map((c) => (c.id === stepId ? { ...c, ...patch } : c)) };
}

/** Sets the agent settings of the step's hook agent `name`. */
function setHookSettings(draft: TrackDraft, stepId: string, name: string, agentSettings: AgentSettings | undefined): TrackDraft {
  const index = draft.steps.find((c) => c.id === stepId)!.before!.findIndex((h) => h.kind === "agent" && h.name === name);
  return setHook(draft, stepId, index, { agentSettings });
}

/** Lines of `after` that differ from `before`, by position. */
function changedLines(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  assert.equal(a.length, b.length, `line count changed:\n${after}`);
  return b.filter((line, i) => line !== a[i]);
}

test("saving an unchanged draft writes the file back as it was, comments included", () => {
  assert.equal(writeTrackFile(DOCS, draftFrom(DOCS)), DOCS);
});

test("renaming a step changes only its name line", () => {
  const draft = withStep(draftFrom(DOCS), "draft", { name: "First draft" });
  assert.deepEqual(changedLines(DOCS, writeTrackFile(DOCS, draft)), ["    name: First draft"]);
});

test("renaming a step written as a flow map keeps it a flow map", () => {
  const draft = withStep(draftFrom(DOCS), "check", { name: "Proofread" });
  assert.deepEqual(changedLines(DOCS, writeTrackFile(DOCS, draft)), ["  - { id: check, name: Proofread, exit: human, changes: revise }"]);
});

test("an edited prompt is written as a | block", () => {
  const draft = withStep(draftFrom(DOCS), "revise", { prompt: "Apply it.\nThen commit.\n" });
  const written = writeTrackFile(DOCS, draft);
  assert.match(written, /  - id: revise\n    name: Revise\n    exit: auto\n    continues: draft\n    prompt: \|\n      Apply it\.\n      Then commit\.\n/);
  assert.match(written, /# Apply the approved draft\.\n/);
});

test("a changed track setting is set in place, and a new one goes in the fixed key order", () => {
  const draft = { ...draftFrom(DOCS), description: "Draft and proofread.", workspace: "main" as const, done: [{ kind: "archive-sessions" as const }] };
  const written = writeTrackFile(DOCS, draft);
  assert.match(written, /^# Docs track, hand-written\.\nid: docs\nname: Docs change\ndescription: Draft and proofread\.\nkey: DOC # short keys\nworkspace: main\nsteps:\n/);
});

test("customizing a built-in for the first time writes its steps with each unedited step's library reference", () => {
  const draft = withStep(draftOf(builtinFeature), "build", { name: "Code it" });
  const written = writeTrackFile(null, draft, builtinFeature);
  assert.match(written, /  - id: build\n    name: Code it\n    exit: auto\n    prompt: "\{prompts\.build\}"\n/);
  assert.match(written, /  - id: review\n[\s\S]*?    prompt: \|-\n      Build reported:\n\n      \{outcome\.build\}\n\n      \{prompts\.review\}\n/);
  assert.doesNotMatch(written, /^name:/m);
  const raw = parse(written) as { id: string; steps: { id: string; name: string; optional?: true; before?: unknown }[] };
  assert.equal(raw.id, "feature");
  assert.deepEqual(raw.steps.map((c) => c.id), ["define", "plan", "build", "run-tests", "review", "qa", "test", "deploy"]);
  assert.equal(raw.steps[2]!.name, "Code it");
  assert.deepEqual([raw.steps[7]!.optional, raw.steps[7]!.before], [true, undefined], "Deploy's hooks are the template's, so they aren't written");
});

test("a built-in agent step turned into a human step is written with exit: human", () => {
  const draft = withStep(draftOf(builtinFeature), "review", { agent: false, prompt: undefined, inherited: undefined, exit: undefined });
  const raw = parse(writeTrackFile(null, draft, builtinFeature)) as { steps: { id: string; exit?: string }[] };
  assert.equal(raw.steps.find((c) => c.id === "review")!.exit, "human");
});

test("resetting a prompt to the built-in writes the template's reference back", () => {
  const current = writeTrackFile(null, withStep(draftOf(builtinFeature), "build", { prompt: "Mine", inherited: undefined }), builtinFeature);
  assert.match(current, /prompt: Mine|prompt: \|-?\n\s+Mine/);
  const builtinBuild = builtinFeature.steps.find((c) => c.id === "build")!.prompt;
  const reset = writeTrackFile(current, withStep(draftFrom(current, builtinFeature), "build", { prompt: builtinBuild, inherited: true }), builtinFeature);
  assert.match(reset, /prompt: "\{prompts\.build\}"/);
  assert.doesNotMatch(reset, /Mine/);
});

test("a new track's file is written whole, in the fixed key order", () => {
  const draft: TrackDraft = {
    id: "ops",
    name: "Ops",
    key: "OPS",
    description: "Run a change.",
    workspace: "main",
    steps: [
      { id: "work", name: "Work", agent: true, exit: "approve", prompt: "Do {task.title}.\n" },
      { id: "check", name: "Check", agent: false, exit: "human", changes: "work" },
    ],
    done: [{ kind: "archive-sessions" }],
  };
  assert.equal(
    writeTrackFile(null, draft),
    `id: ops
name: Ops
key: OPS
description: Run a change.
workspace: main
steps:
  - id: work
    name: Work
    exit: approve
    prompt: |
      Do {task.title}.
  - id: check
    name: Check
    exit: human
    changes: work
`,
  );
});

test("what's written resolves back to the draft", () => {
  const drafts: [string | null, TrackDraft, PromptedTrack?][] = [
    [DOCS, withStep(draftFrom(DOCS), "revise", { prompt: "Line 1\n\nLine 3", routes: { issues: "draft" } })],
    [null, withStep(draftOf(builtinFeature), "plan", { name: "Plan", exit: "auto" }), builtinFeature],
    [null, { ...draftOf(builtinFeature), name: "Features", done: [] }, builtinFeature],
    [DOCS, { ...draftFrom(DOCS), done: [{ kind: "agent", name: "Retro", prompt: "Retro for {task.key}\n" }, { kind: "command", command: "make notes", timeoutMinutes: 4 }, { kind: "archive-workspace" }, { kind: "delete-branch", local: false, remote: true }] }],
  ];
  for (const [current, draft, builtin] of drafts) {
    const written = writeTrackFile(current, draft, builtin);
    const { track, problems } = checkTrack(parse(written), { template: builtin });
    assert.deepEqual(problems.filter((p) => p.severity === "error"), []);
    // A saved step whose prompt is still the template's reference reads as inherited again.
    assert.deepEqual(draftOf({ ...track!, source: builtin ? "customized" : "file" }), draft);
  }
});

test("reordering steps moves each with its comment", () => {
  const draft = draftFrom(DOCS);
  const [first, second, third] = draft.steps;
  const written = writeTrackFile(DOCS, { ...draft, steps: [second!, first!, third!] });
  assert.match(written, /steps:\n  # Apply the approved draft\.\n  - id: revise\n[\s\S]*\n  # The first draft\.\n  - id: draft\n/);
});

test("removing a step takes its comment with it and leaves the others'", () => {
  const draft = draftFrom(DOCS);
  const written = writeTrackFile(DOCS, { ...draft, steps: draft.steps.filter((c) => c.id !== "check").map((c) => (c.id === "revise" ? { ...c, continues: undefined } : c)) });
  assert.doesNotMatch(written, /id: check/);
  assert.match(written, /# The first draft\.\n  - id: draft/);
  assert.match(written, /# Apply the approved draft\.\n  - id: revise/);
  assert.match(written, /# Ask me before adding steps\.\n$/);
  const removeFirst = writeTrackFile(DOCS, { ...draft, steps: draft.steps.slice(1).map((c) => (c.id === "revise" ? { ...c, continues: undefined } : c)) });
  assert.doesNotMatch(removeFirst, /The first draft/);
  assert.match(removeFirst, /steps:\n  # Apply the approved draft\.\n  - id: revise/);
});

test("a new step is added as a block map, with its prompt as a | block", () => {
  const draft = draftFrom(DOCS);
  const added = { id: "polish", name: "Polish", agent: true, exit: "auto" as const, prompt: "Polish {task.title}" };
  const written = writeTrackFile(DOCS, { ...draft, steps: [...draft.steps, added] });
  assert.match(written, /  - id: polish\n    name: Polish\n    exit: auto\n    prompt: \|-\n      Polish \{task\.title\}\n# Ask me/);
});

const HOOKED = `id: hooked
name: Hooked
steps:
  - id: build
    name: Build
    prompt: Build it
  - id: check
    name: Check
    exit: human
    changes: build
    # Records the change.
    before:
      - agent: QA
        prompt: Record {outcome.build}
`;

test("a step's hooks show in the draft with their prompts, and a save keeps the file's hooks", () => {
  const draft = draftFrom(HOOKED);
  assert.deepEqual(draft.steps[1]!.before, [{ kind: "agent", name: "QA", prompt: "Record {outcome.build}" }]);
  const renamed: TrackDraft = { ...draft, steps: draft.steps.map((c) => (c.id === "check" ? { ...c, name: "Check it" } : c)) };
  const text = writeTrackFile(HOOKED, renamed);
  assert.equal(text, HOOKED.replace("name: Check\n", "name: Check it\n"));
  assert.deepEqual(parseTrack(parse(text)).steps[2]!.before, [{ kind: "agent", name: "QA", prompt: "Record {outcome.build}" }]);
});

test("a customized built-in saved with new steps keeps Tests & QA's hook by inheritance", () => {
  const feature = hookedFeature;
  const draft = draftOf(feature);
  const fewer: TrackDraft = { ...draft, steps: draft.steps.filter((c) => c.id !== "define") };
  const text = writeTrackFile(null, fewer, feature);
  assert.doesNotMatch(text, /before:/, "nothing of the hook is written");
  const test = parseTrack(parse(text), { template: feature }).steps.find((c) => c.id === "test")!;
  assert.equal(test.before?.[0]?.name, "QA");
});

test("a new track based on a template is written whole, with template: and each step's library reference", () => {
  const draft: TrackDraft = { ...draftOf(builtinFeature), id: "spike", name: "Spike", key: "SPIKE", template: "feature" };
  const written = writeTrackFile(null, draft, builtinFeature);
  assert.equal(
    written,
    `id: spike
name: Spike
key: SPIKE
description: Define, plan, build, review and test a feature.
template: feature
steps:
  - id: define
    name: Define
    exit: auto
    prompt: "{prompts.define}"
  - id: plan
    name: Plan
    exit: approve
    prompt: "{prompts.plan}"
  - id: build
    name: Build
    exit: auto
    prompt: "{prompts.build}"
  - id: run-tests
    name: Run tests
    script: "{commands.test}"
    optional: true
    routes:
      issues: build
  - id: review
    name: Review
    exit: auto
    routes:
      issues: build
    prompt: |-
      Build reported:

      {outcome.build}

      {prompts.review}
  - id: qa
    name: QA
    exit: auto
    optional: true
    routes:
      issues: build
    prompt: "{prompts.qa}"
  - id: test
    name: Tests & QA
    exit: human
    changes: build
  - id: deploy
    name: Deploy
    exit: human
    changes: build
    optional: true
`,
  );
  // Its structure is its own; a step whose reference is still Feature's reads as inherited.
  const { track } = checkTrack(parse(written), { template: builtinFeature });
  assert.deepEqual(draftOf({ ...track!, source: "customized" }), draft);
});

test("a customized built-in names no template: its id says it", () => {
  const draft = { ...withStep(draftOf(builtinFeature), "build", { name: "Code it" }), template: "feature" };
  assert.doesNotMatch(writeTrackFile(null, draft, builtinFeature), /template:/);
});

test("a track of your own written without a template stays based on none", () => {
  const draft = draftFrom(DOCS);
  assert.equal(writeTrackFile(DOCS, draft), DOCS);
});

// --- Done's actions: Done's before hooks (decision 57) ---

test("Done's actions are written as before hooks on a done entry at the end of the steps, prompts as | blocks, comments kept", () => {
  const draft = {
    ...draftFrom(DOCS),
    done: [
      { kind: "agent" as const, name: "Retro", prompt: "Write a retro.\nKeep it short.\n" },
      { kind: "command" as const, command: "make notes", timeoutMinutes: 15 },
      { kind: "archive-workspace" as const },
      { kind: "delete-branch" as const, local: false, remote: true },
    ],
  };
  const written = writeTrackFile(DOCS, draft);
  assert.ok(
    written.endsWith(
      `  - { id: check, name: Check, exit: human, changes: revise }
  - id: done
    before:
      - agent: Retro
        prompt: |
          Write a retro.
          Keep it short.
      - script: make notes
        minutes: 15
      - builtin: archive-workspace
      - builtin: delete-branch
        local: false
        remote: true
# Ask me before adding steps.
`,
    ),
    written,
  );
  assert.match(written, /^# Docs track, hand-written\.\n/);
  assert.match(written, /  # The first draft\.\n  - id: draft\n/);
  assert.deepEqual(parseTrack(parse(written)).done, draft.done);

  // Reordered, then one removed: the entry follows, and the rest of the file doesn't move.
  const reordered = writeTrackFile(written, { ...draft, done: [draft.done[2]!, draft.done[0]!] });
  assert.match(reordered, /  - id: done\n    before:\n      - builtin: archive-workspace\n      - agent: Retro\n/);
  assert.doesNotMatch(reordered, /make notes/);
  assert.match(reordered, /# Ask me before adding steps\.\n$/);
});

test("saving an untouched template, customized or file track writes no done entry", () => {
  assert.doesNotMatch(writeTrackFile(null, withStep(draftOf(builtinFeature), "build", { name: "Code it" }), builtinFeature), /id: done/);
  const customized = writeTrackFile(null, withStep(draftOf(builtinFeature), "build", { name: "Code it" }), builtinFeature);
  assert.equal(writeTrackFile(customized, draftFrom(customized, builtinFeature), builtinFeature), customized);
  assert.equal(writeTrackFile(DOCS, draftFrom(DOCS)), DOCS);
});

test("going back to the default list removes the done entry", () => {
  const listed = writeTrackFile(DOCS, { ...draftFrom(DOCS), done: [] });
  assert.match(listed, /  - id: done\n    before: \[\]\n/);
  assert.equal(writeTrackFile(listed, { ...draftFrom(listed), done: [{ kind: "archive-workspace" }] }), DOCS);
});

test("a file with the removed cleanup key fails to load, saying what replaced it", () => {
  const old = DOCS.replace("key: DOC # short keys\n", "key: DOC # short keys\ncleanup: false\n");
  assert.throws(() => parseTrack(parse(old)), /cleanup was removed: list Done's before hooks instead/);
});

test("saving keeps another step's own before and after keys as they are", () => {
  const draft = { ...draftFrom(HOOKED), done: [] };
  const written = writeTrackFile(HOOKED, draft);
  assert.ok(written.startsWith(HOOKED), written);
  assert.match(written, /  - id: done\n    before: \[\]\n$/);
});

test("a step's agent settings are written after its prompt in the fixed key order, and clearing them removes the keys", () => {
  const draft = withStep(draftFrom(DOCS), "draft", { agentSettings: { provider: "claude", model: "haiku", effort: "low" } });
  const written = writeTrackFile(DOCS, draft);
  assert.match(written, /      # \{task\.key\} \{task\.title\}\n    provider: claude\n    model: haiku\n    effort: low\n  # Apply the approved draft\./);
  assert.deepEqual(findStep(parseTrack(parse(written)), "draft")!.agentSettings, { provider: "claude", model: "haiku", effort: "low" });
  assert.equal(writeTrackFile(written, withStep(draftFrom(written), "draft", { agentSettings: undefined })), DOCS);
});

test("a customized built-in step with an inherited prompt gets its agent settings, after the template's prompt", () => {
  const draft = withStep(draftOf(builtinFeature), "review", { agentSettings: { provider: "claude", model: "haiku" } });
  const written = writeTrackFile(null, draft, builtinFeature);
  assert.match(written, /      \{prompts\.review\}\n    provider: claude\n    model: haiku\n/);
  const review = findStep(parseTrack(parse(written), { template: builtinFeature }), "review")!;
  assert.deepEqual(review.agentSettings, { provider: "claude", model: "haiku" });
  assert.equal(review.prompt, findStep(builtinFeature, "review")!.prompt);
});

test("a Done agent action's agent settings are written after its prompt", () => {
  const draft = { ...draftFrom(DOCS), done: [{ kind: "agent" as const, name: "Retro", prompt: "Write a retro.", agentSettings: { provider: "claude", model: "haiku" } }] };
  const written = writeTrackFile(DOCS, draft);
  assert.match(written, /      - agent: Retro\n        prompt: \|-?\n          Write a retro\.\n        provider: claude\n        model: haiku\n/);
  assert.deepEqual(parseTrack(parse(written)).done, draft.done);
  assert.equal(writeTrackFile(written, draftFrom(written)), written, "an unchanged list is kept as it is");
});

test("setting QA's agent settings on a built-in writes its before entry with the template's prompt; clearing them follows the template again", () => {
  const qaPrompt = (findStep(hookedFeature, "test")!.before![0] as { prompt: string }).prompt;
  const written = writeTrackFile(null, setHookSettings(draftOf(hookedFeature), "test", "QA", { provider: "claude", model: "haiku" }), hookedFeature);
  assert.match(written, /  - id: test\n(    .*\n)*    before:\n      - agent: QA\n        prompt: \|-\n          Record \{outcome\.build\}\n        provider: claude\n        model: haiku\n/);
  assert.deepEqual(findStep(parseTrack(parse(written), { template: hookedFeature }), "test")!.before, [{ kind: "agent", name: "QA", prompt: qaPrompt, agentSettings: { provider: "claude", model: "haiku" } }]);
  const cleared = writeTrackFile(written, setHookSettings(draftFrom(written, hookedFeature), "test", "QA", undefined), hookedFeature);
  assert.doesNotMatch(cleared, /before:/);
  assert.deepEqual(findStep(parseTrack(parse(cleared), { template: hookedFeature }), "test")!.before, findStep(hookedFeature, "test")!.before!.map((h) => ({ ...h, inherited: true })));
});

test("a file's own before entry keeps its prompt, comments and order when its agent settings change", () => {
  const written = writeTrackFile(HOOKED, setHookSettings(draftFrom(HOOKED), "check", "QA", { provider: "codex" }));
  assert.equal(written, HOOKED.replace("        prompt: Record {outcome.build}\n", "        prompt: Record {outcome.build}\n        provider: codex\n"));
  assert.equal(writeTrackFile(written, setHookSettings(draftFrom(written), "check", "QA", undefined)), HOOKED);
});

test("an inherited before list written for its agent settings keeps a script's time limit and optional", () => {
  const template: PromptedTrack = {
    ...hookedFeature,
    steps: hookedFeature.steps.map((c) => (c.id === "test" ? { ...c, before: [{ kind: "script", name: "Lint", command: "npm run lint", timeoutMinutes: 5, optional: true }, ...c.before!] } : c)),
  };
  const written = writeTrackFile(null, setHookSettings(draftOf(template), "test", "QA", { provider: "claude" }), template);
  assert.match(written, /      - script: npm run lint\n        name: Lint\n        minutes: 5\n        optional: true\n      - agent: QA\n        prompt: \|-\n          Record \{outcome\.build\}\n        provider: claude\n/);
  assert.deepEqual(findStep(parseTrack(parse(written), { template }), "test")!.before![0], { kind: "script", name: "Lint", command: "npm run lint", timeoutMinutes: 5, optional: true });
  assert.doesNotMatch(writeTrackFile(written, draftOf(template), template), /before:/);
});

test("a before list with a script hook is dropped only when it is exactly the template's", () => {
  const template: PromptedTrack = {
    ...hookedFeature,
    steps: hookedFeature.steps.map((c) => (c.id === "test" ? { ...c, before: [{ kind: "script", name: "Lint", command: "npm run lint" }, ...c.before!] } : c)),
  };
  const written = writeTrackFile(null, setHookSettings(draftOf(template), "test", "QA", { provider: "claude" }), template);
  assert.match(written, /      - script: npm run lint\n        name: Lint\n      - agent: QA\n        prompt: \|-\n          Record \{outcome\.build\}\n        provider: claude\n/);
  assert.doesNotMatch(writeTrackFile(written, draftOf(template), template), /before:/);
  const ownScript = written.replace("script: npm run lint", "script: npm run fmt");
  assert.match(writeTrackFile(ownScript, draftFrom(ownScript, template), template), /- script: npm run fmt\n/, "a script hook of its own isn't the template's");
});

test("saving a file whose step says deploy: true keeps that key, and writes neither optional nor Deploy's hooks", () => {
  const text = "id: ship\nname: Ship\nsteps:\n  - id: build\n    name: Build\n    prompt: Build it\n  - id: deploy\n    name: Deploy\n    deploy: true\n";
  const draft = draftFrom(text);
  const written = writeTrackFile(text, { ...draft, name: "Ship it" }, undefined);
  assert.match(written, /  - id: deploy\n    name: Deploy\n    deploy: true\n/);
  assert.doesNotMatch(written, /optional|before/);
});

// --- Hooks created and edited in the editor (FEAT-377) ---

const TWO_HOOKS = `id: hooked
name: Hooked
steps:
  - id: build
    name: Build
    prompt: Build it
  - id: check
    name: Check
    exit: human
    before:
      # Lints first.
      - script: npm run lint
        name: Lint
        minutes: 5
      # Records the change.
      - agent: QA
        prompt: Record {outcome.build}
`;

test("hooks added in the editor are written in the fixed key order, prompts as | blocks", () => {
  let draft = addHook(draftFrom(DOCS), "check", { kind: "script" });
  draft = setHook(draft, "check", 0, { command: "make test", optional: true, confirm: true, inProject: true });
  draft = addHook(draft, "check", { kind: "agent" });
  draft = setHookPrompt(setHook(draft, "check", 1, { name: "QA", optional: true, agentSettings: { provider: "codex" } }), "check", 1, "Record {outcome.draft}");
  const written = writeTrackFile(DOCS, draft);
  assert.match(
    written,
    /  - id: check\n    name: Check\n    exit: human\n    changes: revise\n    before:\n      - script: make test\n        minutes: 15\n        optional: true\n        confirm: true\n        in: project\n      - agent: QA\n        prompt: \|-\n          Record \{outcome\.draft\}\n        provider: codex\n        optional: true\n# Ask me/,
  );
  assert.deepEqual(findStep(parseTrack(parse(written)), "check")!.before, [
    { kind: "script", name: "make test", command: "make test", timeoutMinutes: 15, optional: true, confirm: true, inProject: true },
    { kind: "agent", name: "QA", prompt: "Record {outcome.draft}", agentSettings: { provider: "codex" }, optional: true },
  ]);
});

test("adding a hook to a built-in writes the step's whole hook list, Deploy's left inherited", () => {
  const draft = setHook(addHook(draftOf(builtinFeature), "test", { kind: "script" }), "test", 1, { command: "npm test" });
  const written = writeTrackFile(null, draft, builtinFeature);
  assert.match(written, /  - id: test\n(    .*\n)*    before:\n      - script: \|-\n(          .*\n)+        name: Merges cleanly\n      - script: npm test\n        minutes: 15\n/);
  assert.doesNotMatch(written, /Deploy plan/, "Deploy's hooks still follow the template");
  const loaded = parseTrack(parse(written), { template: builtinFeature });
  assert.deepEqual(findStep(loaded, "test")!.before, [MERGES_CLEANLY_HOOK, { kind: "script", name: "npm test", command: "npm test", timeoutMinutes: 15 }]);
  assert.deepEqual(findStep(loaded, "deploy")!.before, findStep(builtinFeature, "deploy")!.before!.map((h) => (h.kind === "agent" ? { ...h, inherited: true } : h)));
});

test("a moved hook takes its comment with it, and an edited one changes only what changed", () => {
  const moved = writeTrackFile(TWO_HOOKS, moveHook(draftFrom(TWO_HOOKS), "check", 0, 1));
  assert.ok(moved.endsWith("    before:\n      # Records the change.\n      - agent: QA\n        prompt: Record {outcome.build}\n      # Lints first.\n      - script: npm run lint\n        name: Lint\n        minutes: 5\n"), moved);
  const edited = writeTrackFile(TWO_HOOKS, setHook(draftFrom(TWO_HOOKS), "check", 0, { timeoutMinutes: 9 }));
  assert.deepEqual(changedLines(TWO_HOOKS, edited), ["        minutes: 9"]);
});

test("a removed hook leaves the file, and the last one takes before with it", () => {
  const one = writeTrackFile(TWO_HOOKS, removeHook(draftFrom(TWO_HOOKS), "check", 0));
  assert.ok(one.endsWith("    before:\n      # Records the change.\n      - agent: QA\n        prompt: Record {outcome.build}\n"), one);
  assert.doesNotMatch(writeTrackFile(one, removeHook(draftFrom(one), "check", 0)), /before|QA/);
});

// --- Inherited hook prompts (ADR 0001) ---

const deployHooks = findStep(builtinFeature, "deploy")!.before!;
const CUSTOMIZED_FEATURE = "id: feature\nname: Feature (mine)\n";
const deployOf = (text: string) => findStep(parseTrack(parse(text), { template: builtinFeature }), "deploy")!.before;

test("on a customized Feature, Deploy plan inherits its prompt until you edit it, and Reset to template inherits it again", () => {
  const draft = draftFrom(CUSTOMIZED_FEATURE, builtinFeature);
  assert.equal((findStep(draft, "deploy")!.before![0] as { inherited?: true }).inherited, true);
  const edited = writeTrackFile(CUSTOMIZED_FEATURE, setHookPrompt(draft, "deploy", 0, "Plan it: {prompts.deploy}"), builtinFeature);
  assert.match(edited, /    before:\n      - agent: Deploy plan\n        prompt: \|-\n          Plan it: \{prompts\.deploy\}\n        optional: true\n      - script: "\{commands\.deploy\}"\n        name: Deploy\n        optional: true\n        confirm: true\n        in: project\n/);
  assert.deepEqual(deployOf(edited)![0], { kind: "agent", name: "Deploy plan", prompt: "Plan it: {prompts.deploy}", optional: true });
  const reset = writeTrackFile(edited, resetHookPrompt(draftFrom(edited, builtinFeature), "deploy", 0, (deployHooks[0] as { prompt: string }).prompt), builtinFeature);
  assert.doesNotMatch(reset, /before:/);
});

test("renaming an inherited hook agent writes its current text under the new name", () => {
  const written = writeTrackFile(CUSTOMIZED_FEATURE, setHook(draftFrom(CUSTOMIZED_FEATURE, builtinFeature), "deploy", 0, { name: "Plan the deploy" }), builtinFeature);
  assert.deepEqual(deployOf(written)![0], { kind: "agent", name: "Plan the deploy", prompt: (deployHooks[0] as { prompt: string }).prompt, optional: true });
});

test("removing a template hook writes the rest, and adding it back from the template writes no before", () => {
  const removed = removeHook(draftFrom(CUSTOMIZED_FEATURE, builtinFeature), "deploy", 0);
  const written = writeTrackFile(CUSTOMIZED_FEATURE, removed, builtinFeature);
  assert.deepEqual(deployOf(written)!.map((h) => h.name), ["Deploy"]);
  const back = addHook(draftFrom(written, builtinFeature), "deploy", { kind: "template", name: "Deploy plan" }, deployHooks);
  assert.doesNotMatch(writeTrackFile(written, back, builtinFeature), /before:/);
});

// --- The deploy: true alias, and rebuilding Deploy from ready-made hooks (FEAT-377) ---

const ALIAS = "id: ship\nname: Ship\nsteps:\n  - id: build\n    name: Build\n    prompt: Build it\n  - id: deploy\n    name: Deploy\n    deploy: true\n";

test("changing a deploy: true step's hooks writes its hooks and optional out, without deploy", () => {
  const draft = setHook(draftFrom(ALIAS), "deploy", 1, { confirm: undefined });
  const written = writeTrackFile(ALIAS, draft);
  assert.doesNotMatch(written, /deploy: true/);
  const deploy = findStep(parseTrack(parse(written)), "deploy")!;
  assert.equal(deploy.optional, true);
  assert.deepEqual(deploy.before, [
    { kind: "agent", name: "Deploy plan", prompt: "{prompts.deploy}", optional: true },
    { kind: "script", name: "Deploy", command: "{commands.deploy}", optional: true, inProject: true },
  ]);
});

test("unticking optional on a deploy: true step writes its hooks without optional or deploy", () => {
  const written = writeTrackFile(ALIAS, setStepField(draftFrom(ALIAS), "deploy", { optional: undefined }));
  assert.doesNotMatch(written, /deploy: true|optional: true\n  -/);
  const deploy = findStep(parseTrack(parse(written)), "deploy")!;
  assert.equal(deploy.optional, undefined);
  assert.deepEqual(deploy.before!.map((h) => h.name), ["Deploy plan", "Deploy"]);
});

test("a project prompt agent and a project command named deploy rebuild the built-in Deploy on a blank track", () => {
  let draft = setStepField(blankDraft("ship", "Ship", "SHIP"), "work", { optional: true });
  draft = addHook(draft, "work", { kind: "project-prompt", name: "deploy" });
  draft = addHook(draft, "work", { kind: "project-command", name: "deploy" });
  draft = setHook(draft, "work", 1, { confirm: true, inProject: true });
  const work = findStep(parseTrack(parse(writeTrackFile(null, draft))), "work")!;
  const builtin = findStep(BUILTIN_TRACKS.find((t) => t.id === "feature")!, "deploy")!;
  assert.equal(work.optional, builtin.optional);
  assert.deepEqual(hookActions(work), hookActions(findStep(builtinFeature, "deploy")!));
  assert.deepEqual(work.before!.map((h) => h.name), builtin.before!.map((h) => h.name));
});

const CI = `# CI track.
id: ci
name: CI
steps:
  - id: build
    name: Build
    exit: auto
    prompt: Build it
  # The test suite, back to Build when it fails.
  - id: tests
    name: Tests
    script: npm test
    minutes: 20
    routes:
      issues: build
`;

test("a script step round-trips with its comment; a changed time limit changes only its minutes line", () => {
  assert.equal(writeTrackFile(CI, draftFrom(CI)), CI);
  const draft = withStep(draftFrom(CI), "tests", { script: { command: "npm test", timeoutMinutes: 30 } });
  assert.deepEqual(changedLines(CI, writeTrackFile(CI, draft)), ["    minutes: 30"]);
  assert.deepEqual(findStep(parseTrack(parse(writeTrackFile(CI, draft))), "tests")!.script, { command: "npm test", timeoutMinutes: 30 });
});

test("a track that merges on its own round-trips merges: true and its merge step through the editor", () => {
  const text = `id: deps
name: Deps
merges: true
steps:
  - id: judge
    name: Judge risk
    exit: auto
    prompt: Judge it
  - id: merge
    name: Merge
    merge: true
    routes:
      issues: review
  - id: review
    name: Review
    exit: human
`;
  const draft = draftFrom(text);
  assert.equal(draft.merges, true);
  assert.equal(writeTrackFile(text, draft), text);
  const fresh = writeTrackFile(null, draft);
  assert.deepEqual(parseTrack(parse(fresh)), parseTrack(parse(text)));
  assert.match(fresh, /^id: deps\nname: Deps\nmerges: true\n/);
});

test("a track's author list round-trips through the editor as a map under merges, keeping the file's comments", () => {
  const text = `id: deps
name: Deps
# Only Dependabot's PRs merge here.
merges:
  authors:
    - app/dependabot
steps:
  - id: merge
    name: Merge
    merge: true
    routes:
      issues: review
  - id: review
    name: Review
    exit: human
`;
  const draft = draftFrom(text);
  assert.deepEqual(draft.merges, { authors: ["app/dependabot"] });
  assert.equal(writeTrackFile(text, draft), text);
  assert.deepEqual(parseTrack(parse(writeTrackFile(null, draft))).merges, { authors: ["app/dependabot"] });
});

test("saving an older file renames its columns: key to steps: in place, keeping comments, order and untouched keys", () => {
  const old = DOCS.replace("\nsteps:\n", "\ncolumns:\n");
  assert.equal(writeTrackFile(old, draftFrom(old)), DOCS);
});

test("a customized file with neither steps: nor columns: still has neither after a settings-only save", () => {
  const file = "id: feature\nname: My features\n";
  const written = writeTrackFile(file, { ...draftFrom(file, builtinFeature), description: "Mine." }, builtinFeature);
  assert.equal(written, "id: feature\nname: My features\ndescription: Mine.\n");
});

test("a customized older file's columns: becomes steps: when the save writes its structure", () => {
  const file = writeTrackFile(null, withStep(draftOf(builtinFeature), "build", { name: "Code it" }), builtinFeature).replace("\nsteps:\n", "\ncolumns:\n");
  const written = writeTrackFile(file, withStep(draftFrom(file, builtinFeature), "build", { name: "Code" }), builtinFeature);
  assert.match(written, /\nsteps:\n/);
  assert.doesNotMatch(written, /columns:/);
});

test("an old customized file that leaves its prompts out loads them inherited, and its next Save writes the references", () => {
  const old = "id: feature\ncolumns:\n  - { id: build, name: Build, exit: auto }\n  - { id: review, name: Review, exit: auto, routes: { issues: build } }\n";
  const draft = draftFrom(old, builtinFeature);
  assert.deepEqual(draft.steps.map((c) => [c.id, c.inherited ?? false]), [["build", true], ["review", true]]);
  const saved = writeTrackFile(old, draft, builtinFeature);
  assert.match(saved, /id: build, name: Build, exit: auto, prompt: "\{prompts\.build\}"|prompt: "\{prompts\.build\}"/);
  assert.match(saved, /\{prompts\.review\}/);
});

test("a customized file with no steps stays stepless on Save", () => {
  const file = "id: feature\nname: My feature\n";
  assert.equal(writeTrackFile(file, draftFrom(file, builtinFeature), builtinFeature), file);
});

test("a Deploy hook list written out gives Deploy plan the template's reference", () => {
  const draft = removeHook(draftOf(builtinFeature), "deploy", 1);
  const written = writeTrackFile(null, draft, builtinFeature);
  assert.match(written, /      - agent: Deploy plan\n        prompt: "\{prompts\.deploy\}"\n        optional: true\n/);
});
