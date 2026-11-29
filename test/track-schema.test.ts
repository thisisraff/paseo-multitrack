import { test } from "node:test";
import assert from "node:assert/strict";
import { checkTrack, doneHook, parseTrack, trackViewSchema } from "../shared/track-schema.ts";
import { BACKLOG, DEPLOY_HOOKS, DONE, MERGES_CLEANLY_HOOK, defaultTrack, deployStep, findStep, mergeAuthors, trackSource, hasOwnWork, hookView, isHumanStep, isMergeStep, renderPrompt, trackView, type PromptedTrack } from "../shared/tracks.ts";
import { BUILTIN_PROMPTED_TRACKS, expanded, BUILTIN_TRACKS } from "./fixtures/templates.ts";

/** A prompted track as its file would write it: `agent` follows from the prompt, and hook sessions read `agent: <name>`. */
function asFile(track: PromptedTrack) {
  return {
    ...track,
    steps: track.steps.map(({ agent: _, before, script, ...step }) => ({
      ...step,
      ...(script ? { script: script.command, ...(script.timeoutMinutes ? { minutes: script.timeoutMinutes } : {}) } : {}),
      ...(before
        ? {
            before: before.map((s) => {
              const optional = s.optional ? { optional: true } : {};
              if (s.kind === "agent") return { agent: s.name, prompt: s.prompt, ...optional };
              return { script: s.command, name: s.name, ...optional, ...(s.confirm ? { confirm: true } : {}), ...(s.inProject ? { in: "project" } : {}) };
            }),
          }
        : {}),
    })),
  };
}

test("the built-in tracks are valid", () => {
  for (const track of BUILTIN_PROMPTED_TRACKS) {
    const file = asFile(track);
    assert.deepEqual(parseTrack(file), track);
  }
});

test("a step with a prompt is an agent step, and a file can't say so itself", () => {
  const track = parseTrack({ id: "bug", name: "Bug", steps: [{ id: "fix", name: "Fix", prompt: "Fix it" }, { id: "check", name: "Check", exit: "human" }] });
  assert.deepEqual(track.steps.map((c) => [c.id, c.agent]), [["backlog", false], ["fix", true], ["check", false], ["done", false]]);
  assert.throws(() => parseTrack({ id: "bug", name: "Bug", steps: [{ id: "fix", name: "Fix", agent: true }] }), /agent/);
});

test("a minimal track gets Backlog, Done and defaults", () => {
  const track = parseTrack({ id: "bug", name: "Bug", steps: [{ id: "fix", name: "Fix", prompt: "Fix {task.title}", exit: "approve" }] });
  assert.deepEqual(track.steps.map((c) => c.id), ["backlog", "fix", "done"]);
  assert.equal(track.workspace, "worktree");
});

test("broken references and shapes are reported together", () => {
  assert.throws(
    () =>
      parseTrack({
        id: "bug",
        name: "Bug",
        steps: [
          { id: "fix", name: "Fix", prompt: "x", routes: { issues: "nowhere" } },
          { id: "check", name: "Check", exit: "auto", continues: "ghost" },
        ],
      }),
    /route issues → "nowhere" isn't a step.*continues "ghost".*exit "auto" needs a prompt/,
  );
  assert.throws(() => parseTrack({ id: "Bad Id", name: "x", columns: [] }), /id: track ids.*columns/);
  assert.throws(() => parseTrack({ id: "bug", name: "x", steps: [{ id: "a", name: "A", promt: "typo" }] }), /promt/);
});

test("{outcome.<id>} must name a step of the track", () => {
  const steps = (reviewPrompt: string) => [
    { id: "fix", name: "Fix", prompt: "Fix it" },
    { id: "review", name: "Review", prompt: reviewPrompt },
  ];
  assert.throws(
    () => parseTrack({ id: "bug", name: "Bug", steps: steps("See {outcome.plna}") }),
    /review: prompt uses \{outcome\.plna\}, which isn't a step/,
  );
  assert.throws(() => parseTrack({ id: "bug", name: "Bug", steps: steps("See {outcome.Fix}") }), /\{outcome\.Fix\}/);
  assert.doesNotThrow(() => parseTrack({ id: "bug", name: "Bug", steps: steps("See {outcome.fix}") }));
});

test("placeholder text inside a filled-in value isn't expanded again", () => {
  const track = parseTrack({ id: "bug", name: "Bug", steps: [{ id: "constructor", name: "Plan", prompt: "Plan it" }] });
  const prompt = renderPrompt("{task.description} | {prev.outcome} | {outcome.constructor}", track, {
    key: "BUG-1",
    title: "t",
    description: "Mentions {task.base} and $& literally",
    prevOutcome: "Quoted {outcome.constructor}",
    base: "main",
    outcomes: {},
  });
  assert.equal(
    prompt,
    "Mentions {task.base} and $& literally | Quoted {outcome.constructor} | (the Plan step hasn't reported done yet)",
  );
});

test("Tests & QA names its changes step in Feature and Bug fix; Decide has none", () => {
  const step = (trackId: string, stepId: string) => BUILTIN_TRACKS.find((t) => t.id === trackId)!.steps.find((c) => c.id === stepId)!;
  assert.equal(step("feature", "test").changes, "build");
  assert.equal(step("bugfix", "test").changes, "fix");
  assert.equal(step("research", "decide").changes, undefined);
});

test("Tests & QA is a human step; in Feature its only hook is Merges cleanly, Bug fix and Quick fix have none; QA is the optional agent step before it", () => {
  for (const trackId of ["feature", "bugfix", "quick"]) {
    const track = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === trackId)!;
    const step = track.steps.find((c) => c.id === "test")!;
    const hooks = trackId === "feature" ? [MERGES_CLEANLY_HOOK] : undefined;
    assert.deepEqual([step.name, step.exit, step.agent, step.prompt, step.before], ["Tests & QA", "human", false, undefined, hooks], trackId);
    const qa = track.steps.find((c) => c.id === "qa")!;
    assert.equal(track.steps.indexOf(qa) + 1, track.steps.indexOf(step), trackId);
    const prompt = expanded(qa.prompt!);
    for (const needed of ["{round}", "{feedback}", "{commands.qa}", "attach_file", "skipped: no visible change", "skipped: recorder unavailable", "1280", "60 s", "960", ".qa/", "info/exclude"]) {
      assert.ok(prompt.includes(needed), `${trackId}: ${needed}`);
    }
    assert.match(prompt, /Never report `blocked`/);
    assert.doesNotMatch(prompt, /Skill tool|\/(tdd|grilling)\b/);
  }
  assert.deepEqual(trackView(BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!).steps.find((c) => c.id === "qa"), { id: "qa", name: "QA", exit: "auto", agent: true, optional: true, routes: { issues: "build" } });
});

test("a customized Feature adds the QA step by hand: its prompt is inherited by id", () => {
  const builtin = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  const qaStep = { id: "qa", name: "QA", exit: "auto", optional: true, routes: { issues: "build" } };
  const track = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, { id: "review", name: "Review" }, qaStep, { id: "test", name: "Tests & QA", exit: "human", changes: "build" }] }, { template: builtin });
  const qa = findStep(track, "qa")!;
  assert.deepEqual([qa.agent, qa.inherited, qa.optional, qa.prompt], [true, true, true, findStep(builtin, "qa")!.prompt]);
});

test("an old customized Feature whose Tests & QA lists the QA hook without a prompt loads with a warning, without the hook", () => {
  const builtin = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  const { track, problems } = checkTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, { id: "test", name: "Tests & QA", exit: "human", changes: "build", before: [{ agent: "QA", provider: "claude" }] }] }, { template: builtin });
  assert.deepEqual(findStep(track!, "test")!.before, []);
  assert.ok(problems.some((p) => p.severity === "warning" && p.message === 'test: the before session "QA" has no prompt, and the template has none to inherit; it was left out'));
  const own = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, { id: "test", name: "Tests & QA", exit: "human", changes: "build", before: [{ agent: "QA", prompt: "Record {outcome.build}" }] }] }, { template: builtin });
  assert.equal(findStep(own, "test")!.before?.[0]?.name, "QA", "one that writes its own prompt keeps it");
});

test("a changes step must be an agent step, named from a human step", () => {
  const track = (test: Record<string, unknown>, build: Record<string, unknown> = { prompt: "Build it" }) => ({
    id: "t",
    name: "T",
    steps: [{ id: "build", name: "Build", ...build }, { id: "test", name: "Test", ...test }],
  });
  assert.equal(parseTrack(track({ exit: "human", changes: "build" })).steps[2]!.changes, "build");
  assert.doesNotThrow(() => parseTrack(track({ changes: "build" })), "no prompt is a human step too");
  assert.throws(() => parseTrack(track({ exit: "human", changes: "ghost" })), /test: changes "ghost", which isn't a step/);
  assert.throws(() => parseTrack(track({ exit: "human", changes: "build" }, {})), /test: changes "build", which has no agent/);
  assert.throws(() => parseTrack(track({ prompt: "Test it", exit: "auto", changes: "build" })), /test: only a human step can name a changes step/);
});

test("a step's before hook is a list of agent sessions, each with a name and a prompt", () => {
  const track = (test: Record<string, unknown>) => ({
    id: "t",
    name: "T",
    steps: [{ id: "build", name: "Build", prompt: "Build it" }, { id: "test", name: "Tests & QA", exit: "human", changes: "build", ...test }],
  });
  const parsed = parseTrack(track({ before: [{ agent: "QA", prompt: "Record it, round {round}" }] })).steps[2]!;
  assert.deepEqual(parsed.before, [{ kind: "agent", name: "QA", prompt: "Record it, round {round}" }]);
  assert.equal(parsed.agent, false, "a hook doesn't make the step an agent step");
  assert.equal(parsed.changes, "build");
  assert.throws(() => parseTrack(track({ before: [{ agent: "QA" }] })), /prompt/);
  assert.throws(() => parseTrack(track({ before: [{ agent: "QA", prompt: "a" }, { agent: "QA", prompt: "b" }] })), /test: two before sessions are named "QA"/);
  assert.throws(() => parseTrack(track({ before: [{ agent: "QA", prompt: "Use {qa.nope}" }] })), /test: prompt uses \{qa\.nope\}, which isn't a placeholder/);
});

test("a step hook is an agent or a script, with minutes for a script and optional for either; builtin and after hooks stay refused", () => {
  const track = (test: Record<string, unknown>) => ({ id: "t", name: "T", steps: [{ id: "test", name: "Test", exit: "human", ...test }] });
  const parsed = parseTrack(track({ before: [{ script: "{commands.lint}", name: "Lint", minutes: 5, optional: true }, { script: "npm run e2e" }, { agent: "Look", prompt: "Look", optional: true }] })).steps[1]!;
  assert.deepEqual(parsed.before, [
    { kind: "script", name: "Lint", command: "{commands.lint}", timeoutMinutes: 5, optional: true },
    { kind: "script", name: "npm run e2e", command: "npm run e2e" },
    { kind: "agent", name: "Look", prompt: "Look", optional: true },
  ]);
  assert.throws(() => parseTrack(track({ before: [{ agent: "Look", prompt: "Look", minutes: 5 }] })), /test: minutes only go with script/);
  assert.throws(() => parseTrack(track({ before: [{ builtin: "archive-workspace" }] })), /test: a builtin session runs only in Done's before hooks/);
  assert.throws(() => parseTrack(track({ after: [{ agent: "Notes", prompt: "Write notes" }] })), /test: after hooks aren't supported yet/);
  assert.throws(() => parseTrack({ id: "t", name: "T", steps: [{ id: "backlog", name: "Backlog", before: [{ script: "npm run lint" }] }, { id: "test", name: "Test", exit: "human" }] }), /backlog: Backlog can't have hooks/);
});

test("Done's hooks take optional too, and the track writer keeps it", () => {
  const parsed = parseTrack({ id: "t", name: "T", steps: [{ id: "build", name: "Build", prompt: "b" }, { id: "done", before: [{ script: "{commands.changelog}", name: "Changelog", optional: true }, { builtin: "archive-workspace" }] }] });
  assert.deepEqual(parsed.done, [{ kind: "command", name: "Changelog", command: "{commands.changelog}", timeoutMinutes: 15, optional: true }, { kind: "archive-workspace" }]);
  assert.deepEqual(doneHook(parsed.done![0]!), { script: "{commands.changelog}", name: "Changelog", minutes: 15, optional: true });
});

test("a script hook takes confirm: true and in: project, on any step and on Done; an agent or builtin refuses them", () => {
  const track = (before: unknown[]) => ({ id: "t", name: "T", steps: [{ id: "ship", name: "Ship", exit: "human", before }] });
  const parsed = parseTrack(track([{ script: "{commands.deploy}", name: "Deploy", confirm: true, in: "project", optional: true }])).steps[1]!;
  assert.deepEqual(parsed.before, [{ kind: "script", name: "Deploy", command: "{commands.deploy}", optional: true, inProject: true, confirm: true }]);
  assert.throws(() => parseTrack(track([{ agent: "Look", prompt: "Look", confirm: true }])), /ship: confirm only goes with script/);
  assert.throws(() => parseTrack(track([{ agent: "Look", prompt: "Look", in: "project" }])), /ship: in only goes with script/);
  assert.throws(() => parseTrack(track([{ script: "x", in: "worktree" }])), /in/);
  const done = parseTrack({ id: "t", name: "T", steps: [{ id: "build", name: "Build", prompt: "b" }, { id: "done", before: [{ script: "./ship.sh", name: "Ship", confirm: true, in: "project" }] }] }).done!;
  assert.deepEqual(done, [{ kind: "command", name: "Ship", command: "./ship.sh", timeoutMinutes: 15, inProject: true, confirm: true }]);
  assert.deepEqual(doneHook(done[0]!), { script: "./ship.sh", name: "Ship", minutes: 15, in: "project", confirm: true });
  assert.throws(() => parseTrack({ id: "t", name: "T", steps: [{ id: "build", name: "Build", prompt: "b" }, { id: "done", before: [{ builtin: "archive-workspace", confirm: true }] }] }), /done: confirm only goes with script/);
});

test("a step prompt can use {commands.qa}, {round}, {feedback} and any {commands.<name>}", () => {
  const { track, problems } = checkTrack({ id: "t", name: "T", steps: [{ id: "build", name: "Build", prompt: "Port {commands.qa}, round {round}: {feedback}. Run {commands.anything}" }] });
  assert.ok(track);
  assert.deepEqual(problems, []);
});

/** Feature as a template with a QA hook on Tests & QA, as the built-in had before QA became a step. */
const hookedFeature: PromptedTrack = (() => {
  const builtin = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  return { ...builtin, steps: builtin.steps.map((c) => (c.id === "test" ? { ...c, before: [{ kind: "agent" as const, name: "QA", prompt: "Record {outcome.build}" }] } : c)) };
})();

test("a customized track keeps a template step's hooks unless its file says otherwise", () => {
  const builtin = hookedFeature;
  const inherited = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, { id: "test", name: "Check", exit: "human", changes: "build" }] }, { template: builtin });
  assert.equal(findStep(inherited, "test")!.before?.[0]?.name, "QA");
  const settingsOnly = parseTrack({ id: "feature", name: "Mine" }, { template: builtin });
  assert.equal(findStep(settingsOnly, "test")!.before?.[0]?.name, "QA");
  const none = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, { id: "test", name: "Check", exit: "human", changes: "build", before: [] }] }, { template: builtin });
  assert.deepEqual(findStep(none, "test")!.before, []);
});

test("a hook agent carries its own agent settings; a prompt-less one in a template-based file inherits the template hook's prompt by name", () => {
  const builtin = hookedFeature;
  const qa = findStep(builtin, "test")!.before![0]!;
  const test = { id: "test", name: "Tests & QA", exit: "human", changes: "build", before: [{ agent: "QA", provider: "claude", model: "haiku" }] };
  const customized = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, test] }, { template: builtin });
  assert.deepEqual(findStep(customized, "test")!.before, [{ ...qa, inherited: true, agentSettings: { provider: "claude", model: "haiku" } }]);
  const based = parseTrack({ id: "mine", name: "Mine", template: "feature", steps: [{ id: "build", name: "Build" }, test] }, { template: builtin });
  assert.deepEqual(findStep(based, "test")!.before, findStep(customized, "test")!.before);
  assert.throws(() => parseTrack({ id: "mine", name: "Mine", steps: [{ id: "build", name: "Build", prompt: "b" }, test] }), /test: the before session "QA" needs a prompt/, "no template, nothing to inherit");
});

test("agent settings on a script hook, or a hook's model without a provider, are track errors", () => {
  const track = (before: unknown[]) => ({ id: "t", name: "T", steps: [{ id: "test", name: "Test", exit: "human", before }] });
  assert.throws(() => parseTrack(track([{ script: "npm run e2e", model: "haiku" }])), /test: model only goes with agent/);
  assert.throws(() => parseTrack(track([{ agent: "QA", prompt: "Record", model: "haiku" }])), /test: model only goes with provider/);
});

test("cleanup is an error that says to list Done's before hooks", () => {
  const steps = [{ id: "fix", name: "Fix", prompt: "Fix it", exit: "approve" }];
  assert.throws(() => parseTrack({ id: "bug", name: "Bug", cleanup: false, steps }), /cleanup was removed: list Done's before hooks instead/);
  assert.throws(() => parseTrack({ id: "feature", name: "My feature", cleanup: true }, { template: builtinFeature }), /cleanup was removed/);
});

test("a track may set the key prefix of its tasks: a few capitals and digits", () => {
  const steps = [{ id: "draft", name: "Draft", prompt: "Draft it" }];
  assert.equal(parseTrack({ id: "docs", name: "Docs", key: "DOC", steps }).key, "DOC");
  assert.equal(parseTrack({ id: "docs", name: "Docs", steps }).key, undefined);
  assert.throws(() => parseTrack({ id: "docs", name: "Docs", key: "doc", steps }), /key: .*capital/);
  assert.throws(() => parseTrack({ id: "docs", name: "Docs", key: "DOCUMENTATION", steps }), /key: .*capital/);
});

test("{task.key} is the task's key, and stays literal inside a filled-in value", () => {
  const track = parseTrack({ id: "bug", name: "Bug", steps: [{ id: "fix", name: "Fix", prompt: "Fix it" }] });
  const prompt = renderPrompt("# {task.key} {task.title}\n\n{task.description}", track, {
    key: "BUG-7",
    title: "Crash on start",
    description: "Mentions {task.key} literally",
    prevOutcome: null,
    base: null,
    outcomes: {},
  });
  assert.equal(prompt, "# BUG-7 Crash on start\n\nMentions {task.key} literally");
});

test("checkTrack reports each problem with its step and field instead of throwing", () => {
  const { track, problems } = checkTrack({
    id: "bug",
    name: "Bug",
    steps: [
      { id: "fix", name: "Fix", prompt: "x", routes: { issues: "nowhere" } },
      { id: "check", name: "Check", exit: "auto", continues: "ghost" },
    ],
  });
  assert.equal(track, null);
  assert.deepEqual(
    problems.map((p) => [p.stepId, p.field, p.severity]),
    [
      ["fix", "routes", "error"],
      ["check", "continues", "error"],
      ["check", "exit", "error"],
    ],
  );
  assert.equal(problems[0]!.message, `fix: route issues → "nowhere" isn't a step`);
});

test("checkTrack points shape problems at the step and field they're in", () => {
  const { problems } = checkTrack({ id: "bug", name: "", columns: [{ id: "fix", name: "Fix", prompt: 5 }] });
  assert.deepEqual(
    problems.map((p) => [p.stepId, p.field]),
    [
      [undefined, "name"],
      ["fix", "prompt"],
    ],
  );
  assert.match(problems[1]!.message, /^columns\.0\.prompt: /);
});

test("a valid track checks without problems and resolves like parseTrack", () => {
  const raw = { id: "bug", name: "Bug", steps: [{ id: "fix", name: "Fix", prompt: "Fix it" }] };
  const { track, problems } = checkTrack(raw);
  assert.deepEqual(problems, []);
  assert.deepEqual(track, parseTrack(raw));
});

test("an agent step's provider, model, mode and effort are its agent settings; unknown values aren't file errors", () => {
  const track = parseTrack({ id: "bug", name: "Bug", steps: [{ id: "fix", name: "Fix", prompt: "Fix it", provider: "gemini", model: "no-such-model", mode: "plan", effort: "high" }] });
  const fix = findStep(track, "fix")!;
  assert.deepEqual(fix.agentSettings, { provider: "gemini", model: "no-such-model", mode: "plan", effort: "high" });
  assert.ok(!("provider" in fix));
  assert.equal(findStep(parseTrack({ id: "bug", name: "Bug", steps: [{ id: "fix", name: "Fix", prompt: "x" }] }), "fix")!.agentSettings, undefined);
});

test("agent settings on a continues step, on a human step, or a model, mode or effort without a provider are track errors", () => {
  const { problems } = checkTrack({
    id: "bug",
    name: "Bug",
    steps: [
      { id: "build", name: "Build", prompt: "Build", model: "opus" },
      { id: "fix", name: "Fix", prompt: "Fix", continues: "build", provider: "claude" },
      { id: "check", name: "Check", exit: "human", provider: "codex" },
    ],
  });
  assert.deepEqual(
    problems.map((p) => [p.stepId, p.field, p.message]),
    [
      ["build", "model", "build: model only goes with provider"],
      ["fix", "provider", "fix: a continues step keeps the agent it continues, so it can't set agent settings"],
      ["check", "provider", "check: only an agent step can set agent settings"],
    ],
  );
});

const builtinFeature = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
const builtinPrompt = (stepId: string) => builtinFeature.steps.find((c) => c.id === stepId)!.prompt!;

test("a customized track's step without a prompt inherits the built-in's, by step id", () => {
  const track = parseTrack(
    { id: "feature", steps: [{ id: "build", name: "Code it", exit: "auto" }, { id: "review", name: "Review", exit: "auto" }] },
    { template: builtinFeature },
  );
  assert.equal(track.name, "Feature");
  assert.equal(track.key, "FEAT");
  const build = track.steps.find((c) => c.id === "build")!;
  assert.equal(build.name, "Code it");
  assert.equal(build.prompt, builtinPrompt("build"));
  assert.equal(build.inherited, true);
  assert.equal(build.agent, true);
});

test("a prompt written in a customized track is its own, not inherited", () => {
  const track = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build", exit: "auto", prompt: "Mine" }] }, { template: builtinFeature });
  const build = track.steps.find((c) => c.id === "build")!;
  assert.equal(build.prompt, "Mine");
  assert.equal(build.inherited, undefined);
});

test("a prompt written in a customized track that is the built-in's own text still reads as inherited", () => {
  // The editor writes every agent step's prompt on save, an untouched one included.
  const track = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build", exit: "auto", prompt: builtinPrompt("build") }] }, { template: builtinFeature });
  const build = track.steps.find((c) => c.id === "build")!;
  assert.equal(build.prompt, builtinPrompt("build"));
  assert.equal(build.inherited, true);
});

test("exit: human makes a built-in agent step a human step in a customized track", () => {
  const track = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build", exit: "auto" }, { id: "review", name: "Review", exit: "human" }] }, { template: builtinFeature });
  const review = track.steps.find((c) => c.id === "review")!;
  assert.equal(review.agent, false);
  assert.equal(review.prompt, undefined);
});

test("a step a customized track adds without a prompt is a human step", () => {
  const track = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build", exit: "auto" }, { id: "verify", name: "Verify" }] }, { template: builtinFeature });
  assert.equal(track.steps.find((c) => c.id === "verify")!.agent, false);
});

test("a settings-only file keeps the built-in's steps, with every prompt inherited", () => {
  const track = parseTrack({ id: "feature", name: "My feature" }, { template: builtinFeature });
  assert.equal(track.name, "My feature");
  assert.deepEqual(track.steps.map((c) => c.id), builtinFeature.steps.map((c) => c.id));
  for (const step of track.steps.filter((c) => c.agent)) {
    assert.equal(step.prompt, builtinPrompt(step.id));
    assert.equal(step.inherited, true);
  }
});

test("problems in an inherited prompt are warnings, so the customized track still loads", () => {
  // Review inherits a lead-in that quotes {outcome.build}, and this file has no Build.
  const { track, problems } = checkTrack({ id: "feature", steps: [{ id: "review", name: "Review", exit: "auto" }] }, { template: builtinFeature });
  assert.ok(track);
  assert.deepEqual(
    problems.map((p) => [p.stepId, p.field, p.severity]),
    [["review", "prompt", "warning"]],
  );
});

test("a prompt written as the template's own text only warns of its problems, as an inherited one does", () => {
  // The editor writes an inherited prompt into the file; Review's quotes {outcome.build}, and this file has no Build.
  const prompt = findStep(builtinFeature, "review")!.prompt;
  const { track, problems } = checkTrack({ id: "feature", steps: [{ id: "review", name: "Review", exit: "auto", prompt }] }, { template: builtinFeature });
  assert.ok(track);
  assert.deepEqual(
    problems.map((p) => [p.stepId, p.field, p.severity]),
    [["review", "prompt", "warning"]],
  );
});

test("an unknown placeholder is a track error naming its line and the likely fix", () => {
  const raw = { id: "bug", name: "Bug", steps: [{ id: "fix", name: "Fix", prompt: "Fix it.\n\n# {task.key} {task.titel}" }] };
  assert.throws(() => parseTrack(raw), /fix: prompt uses \{task\.titel\}, which isn't a placeholder \(line 3; did you mean \{task\.title\}\?\)/);
  const { problems } = checkTrack(raw);
  assert.deepEqual(problems.map((p) => [p.stepId, p.field, p.line, p.suggestion]), [["fix", "prompt", 3, "{task.title}"]]);
});

test("{outcome.<id>} naming a human step is a track error", () => {
  const raw = { id: "bug", name: "Bug", steps: [{ id: "fix", name: "Fix", prompt: "See {outcome.test}" }, { id: "test", name: "Test", exit: "human" }] };
  assert.throws(() => parseTrack(raw), /fix: prompt uses \{outcome\.test\}, but Test is a human step/);
});

test("every built-in prompt passes the placeholder checks", () => {
  for (const track of BUILTIN_PROMPTED_TRACKS) {
    const file = asFile(track);
    assert.deepEqual(checkTrack(file).problems, [], track.id);
  }
});

test("Feature, Bug fix and Quick fix deploy between Test and Done, sending changes back to Build and Fix", () => {
  const route = (id: string) => BUILTIN_TRACKS.find((t) => t.id === id)!.steps.map((c) => c.id).slice(-3);
  assert.deepEqual(route("feature"), ["test", "deploy", "done"]);
  assert.deepEqual(route("bugfix"), ["test", "deploy", "done"]);
  const deploy = (id: string) => BUILTIN_TRACKS.find((t) => t.id === id)!.steps.find((c) => c.id === "deploy");
  assert.deepEqual(deploy("feature"), {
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
  assert.equal(deploy("bugfix")!.changes, "fix");
  assert.ok(!BUILTIN_TRACKS.some((t) => t.steps.some((c) => c.deploy)), "no built-in step is a deploy step");
});

test("Quick fix builds, reviews, tests and deploys, with no approval gate before Review", () => {
  const quick = BUILTIN_TRACKS.find((t) => t.id === "quick")!;
  assert.deepEqual(quick.steps, [
    BACKLOG,
    { id: "build", name: "Build", exit: "auto", agent: true },
    { id: "review", name: "Review", exit: "auto", agent: true, routes: { issues: "build" } },
    { id: "qa", name: "QA", exit: "auto", agent: true, optional: true, routes: { issues: "build" } },
    { id: "test", name: "Tests & QA", exit: "human", agent: false, changes: "build" },
    { id: "deploy", name: "Deploy", exit: "human", agent: false, optional: true, changes: "build", before: DEPLOY_HOOKS.map(hookView) },
    DONE,
  ]);
});

test("an older file's deploy: true reads as an optional human step with the built-in Deploy's hooks, and several may", () => {
  const track = (steps: Record<string, unknown>[]) => ({ id: "t", name: "T", steps: [{ id: "build", name: "Build", prompt: "Build it" }, ...steps] });
  const { track: parsed, problems } = checkTrack(track([{ id: "ship", name: "Ship", exit: "human", deploy: true, changes: "build" }, { id: "prod", name: "Prod", deploy: true }]));
  assert.deepEqual(problems, []);
  const ship = parsed!.steps.find((c) => c.id === "ship")!;
  // Its agent's prompt isn't the file's own, as a template's isn't: a problem in it is only a warning.
  const inherited = DEPLOY_HOOKS.map((h) => (h.kind === "agent" ? { ...h, inherited: true } : h));
  assert.deepEqual(ship, { id: "ship", name: "Ship", exit: "human", changes: "build", optional: true, before: inherited, agent: false });
  assert.equal(parsed!.steps.find((c) => c.id === "prod")!.optional, true);
  assert.ok(!parsed!.steps.some((c) => c.deploy), "no parsed step is a deploy step");

  const own = checkTrack(track([{ id: "ship", name: "Ship", deploy: true, before: [{ script: "./ship.sh" }] }]));
  assert.deepEqual(own.track!.steps.find((c) => c.id === "ship")!.before, [{ kind: "script", name: "./ship.sh", command: "./ship.sh" }]);
  assert.deepEqual(own.problems.map((p) => [p.severity, p.message]), [["warning", "ship: deploy: true with a before of its own only makes the step optional; Deploy's hooks are left out"]]);

  assert.throws(() => parseTrack(track([{ id: "ship", name: "Ship", deploy: true, prompt: "Ship it" }])), /ship: a deploy step can't have a prompt/);
  assert.throws(() => parseTrack(track([{ id: "ship", name: "Ship", deploy: true, exit: "approve" }])), /ship: a deploy step/);
  assert.throws(() => parseTrack(track([{ id: "backlog", name: "Backlog", deploy: true }])), /backlog: Backlog and Done can't be a deploy step/);
  // Done's entry takes only its name and its hooks (decision 57).
  assert.throws(() => parseTrack(track([{ id: "done", name: "Done", deploy: true }])), /done: Unrecognized key: "deploy"/);
  assert.throws(() => parseTrack(track([{ id: "ship", name: "Ship", deploy: false }])), /deploy/);
});

test("a customized Feature or Bug fix that still says deploy: true on Deploy loads with Deploy's hooks and no new problems", () => {
  for (const id of ["feature", "bugfix"]) {
    const template = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === id)!;
    const steps = template.steps.filter((c) => c.id !== "backlog" && c.id !== "done").map(({ agent: _a, prompt: _p, inherited: _i, before: _b, optional: _o, script, ...c }) => ({ ...c, ...(script ? { script: script.command } : {}) })).map((c) => (c.id === "deploy" ? { ...c, deploy: true } : c));
    const { track, problems } = checkTrack({ id, steps }, { template });
    assert.deepEqual(problems, [], id);
    assert.deepEqual(findStep(track!, "deploy")!.before?.map((h) => h.name), ["Deploy plan", "Deploy"], id);
    assert.equal(findStep(track!, "deploy")!.optional, true, id);
  }
});

// --- Done's actions: Done's before hooks (decision 57) ---

const build = { id: "build", name: "Build", prompt: "Build {task.title}", exit: "auto" };
const withDone = (before: unknown, over: Record<string, unknown> = {}) => ({ id: "docs", name: "Docs", steps: [build, { id: "done", before }], ...over });

test("a track file lists Done's actions as before hooks on a done entry at the end of its steps", () => {
  const track = parseTrack(withDone([{ builtin: "archive-sessions", name: "Close sessions" }, { builtin: "delete-branch", local: false }]));
  assert.deepEqual(track.done, [{ kind: "archive-sessions", name: "Close sessions" }, { kind: "delete-branch", local: false, remote: true }]);
  assert.deepEqual(track.steps.map((c) => c.id), ["backlog", "build", "done"]);
  assert.equal(track.steps.at(-1)!.name, "Done");
  assert.equal(track.steps.at(-1)!.before, undefined, "Done's hooks run as its actions, not as other steps' hooks do");
});

test("before: [] means the snapshot only; a file without Done's before gets the default", () => {
  assert.deepEqual(parseTrack(withDone([])).done, []);
  assert.equal(parseTrack({ id: "docs", name: "Docs", steps: [build] }).done, undefined);
  assert.equal(parseTrack({ id: "docs", name: "Docs", steps: [build, { id: "done", name: "Shipped" }] }).done, undefined);
});

test("a Done agent action carries its own agent settings; on a script or built-in they're errors", () => {
  const track = parseTrack(withDone([{ agent: "Retro", prompt: "Write a retro", provider: "claude", model: "haiku" }]));
  assert.deepEqual(track.done, [{ kind: "agent", name: "Retro", prompt: "Write a retro", agentSettings: { provider: "claude", model: "haiku" } }]);
  const { problems } = checkTrack(withDone([{ script: "make notes", model: "haiku" }, { builtin: "archive-workspace", provider: "claude" }, { agent: "Retro", prompt: "x", effort: "low" }]));
  assert.deepEqual(
    problems.map((p) => [p.field, p.message]),
    [
      ["before.0", "done: model only goes with agent"],
      ["before.1", "done: provider only goes with agent"],
      ["before.2", "done: effort only goes with provider"],
    ],
  );
});

test("an agent hook keeps its prompt and a script its command; a script's time limit defaults to 15 minutes", () => {
  const track = parseTrack(
    withDone([
      { agent: "Retro", prompt: "Write a retro for {task.key}, round {round}. Build said: {outcome.build}" },
      { script: "npm run changelog", name: "Changelog", minutes: 5 },
      { script: "make tidy" },
      { builtin: "archive-workspace" },
    ]),
  );
  assert.deepEqual(track.done, [
    { kind: "agent", name: "Retro", prompt: "Write a retro for {task.key}, round {round}. Build said: {outcome.build}" },
    { kind: "command", name: "Changelog", command: "npm run changelog", timeoutMinutes: 5 },
    { kind: "command", command: "make tidy", timeoutMinutes: 15 },
    { kind: "archive-workspace" },
  ]);
});

const problemsOf = (raw: unknown) => checkTrack(raw).problems.map((p) => [p.stepId, p.field, p.message]);

test("mistakes in Done's hooks are errors placed on done and the offending hook", () => {
  assert.deepEqual(problemsOf({ id: "docs", name: "Docs", columns: [{ id: "done", before: [] }, build] }), [["done", "id", "columns.0: done must be the last step"]]);
  assert.deepEqual(
    problemsOf({ id: "docs", name: "Docs", steps: [build, { id: "done", prompt: "Wrap up", before: [] }] }).map(([c, f]) => [c, f]),
    [["done", "prompt"]],
  );
  assert.deepEqual(problemsOf({ id: "docs", name: "Docs", steps: [build, { id: "done", actions: [] }] }).map(([c, f]) => [c, f]), [["done", "actions"]], "the old actions: key is gone");
  assert.deepEqual(problemsOf(withDone([{ agent: "Retro" }])), [["done", "before.0", "done: the before session \"Retro\" needs a prompt"]]);
  assert.deepEqual(problemsOf(withDone([{ builtin: "teleport" }])).map(([c, f]) => [c, f]), [["done", "before.0"]]);
  assert.deepEqual(problemsOf(withDone([{ prompt: "x" }])), [["done", "before.0", "done: a before session is an agent, a script or a builtin"]]);
  assert.deepEqual(problemsOf(withDone([{ agent: "A", script: "x", prompt: "p" }])), [["done", "before.0", "done: a before session is an agent, a script or a builtin"]]);
  assert.deepEqual(problemsOf(withDone([{ script: "x", minutes: 0 }])).map(([c, f]) => [c, f]), [["done", "before.0"]]);
  assert.deepEqual(problemsOf(withDone([{ builtin: "archive-workspace", local: true }])), [["done", "before.0", "done: local and remote only go with builtin: delete-branch"]]);
  assert.deepEqual(problemsOf(withDone([{ agent: "Retro", name: "Other", prompt: "a" }])), [["done", "before.0", "done: name doesn't go with agent (agent: is the name)"]]);
  assert.deepEqual(problemsOf(withDone([{ builtin: "delete-branch", local: false, remote: false }])), [["done", "before.0", "done: Delete the branch needs local, remote or both"]]);
  assert.deepEqual(problemsOf(withDone([{ agent: "Retro", prompt: "a" }, { agent: "Retro", prompt: "b" }])), [["done", "before.1", "done: two before sessions are named \"Retro\""]]);
  assert.deepEqual(problemsOf({ id: "docs", name: "Docs", steps: [build, { id: "done", after: [{ script: "x" }] }] }), [["done", "after", "done: after hooks aren't supported yet"]]);
});

test("Backlog can't have hooks, and the builtin kind runs only in Done's before", () => {
  assert.throws(() => parseTrack({ id: "t", name: "T", steps: [{ id: "backlog", name: "Backlog", before: [{ agent: "A", prompt: "p" }] }, build] }), /backlog: Backlog can't have hooks/);
  assert.throws(() => parseTrack({ id: "t", name: "T", steps: [{ ...build, before: [{ builtin: "archive-workspace" }] }] }), /build: a builtin session runs only in Done's before hooks/);
});

test("Done's actions are checked for order: nothing that needs the worktree after it's archived", () => {
  assert.deepEqual(problemsOf(withDone([{ builtin: "archive-workspace" }, { agent: "Retro", prompt: "Retro" }])), [
    ["done", "before.1", "done: Retro needs the worktree, so it must come before Archive the workspace"],
  ]);
  assert.deepEqual(problemsOf(withDone([{ builtin: "delete-branch" }, { builtin: "archive-workspace" }])), [
    ["done", "before.0", "done: Delete the branch must come after Archive the workspace (git won't delete a branch a worktree has checked out)"],
  ]);
  assert.deepEqual(problemsOf(withDone([{ builtin: "archive-workspace" }, { builtin: "archive-sessions" }])), [["done", "before.1", "done: Done archives once: Archive the sessions comes after Archive the workspace"]]);
  assert.deepEqual(problemsOf(withDone([{ builtin: "archive-workspace" }, { builtin: "delete-branch" }, { builtin: "delete-branch", name: "Again", remote: false }])), [
    ["done", "before.2", "done: Again appears twice"],
  ]);
  const onlyRemote = checkTrack(withDone([{ builtin: "delete-branch" }]));
  assert.ok(onlyRemote.track, "a warning doesn't stop the track loading");
  assert.deepEqual(onlyRemote.problems.map((p) => [p.field, p.severity]), [["before.0", "warning"]]);
});

test("a main-checkout track can't archive the workspace or delete a branch, and needs the checkout before archiving the sessions", () => {
  const main = (before: unknown) => withDone(before, { workspace: "main" });
  assert.deepEqual(problemsOf(main([{ builtin: "archive-workspace" }])), [["done", "before.0", "done: a main-checkout track can't archive the workspace (it's shared): archive the sessions instead"]]);
  assert.deepEqual(problemsOf(main([{ builtin: "archive-sessions" }, { builtin: "delete-branch" }])), [["done", "before.1", "done: a main-checkout track has no branch of its own to delete"]]);
  assert.deepEqual(problemsOf(main([{ builtin: "archive-sessions" }, { script: "make notes" }])), [
    ["done", "before.1", "done: Command needs the workspace, so it must come before Archive the sessions"],
  ]);
  assert.deepEqual(problemsOf(main([{ script: "make notes" }, { builtin: "archive-sessions" }])), []);
});

test("an agent hook's prompt is checked like a hook's, labelled with its name", () => {
  assert.deepEqual(problemsOf(withDone([{ agent: "Retro", prompt: "Plan was {outcome.plan}, see {task.titel}" }])).map(([c, f, m]) => [c, f, m]), [
    ["done", "before.0", "done: Retro uses {outcome.plan}, which isn't a step (line 1)"],
    ["done", "before.0", "done: Retro uses {task.titel}, which isn't a placeholder (line 1; did you mean {task.title}?)"],
  ]);
});

test("a customized track inherits Done's before from its template unless its file lists it", () => {
  const withTemplateDone = { ...builtinFeature, done: [{ kind: "archive-sessions" as const }] };
  assert.deepEqual(parseTrack({ id: "feature", name: "Mine" }, { template: withTemplateDone }).done, [{ kind: "archive-sessions" }]);
  const steps = builtinFeature.steps.filter((c) => c.id !== "backlog" && c.id !== "done").map(({ agent: _a, prompt: _p, inherited: _i, before: _b, after: _f, script, ...c }) => ({ ...c, ...(script ? { script: script.command } : {}) }));
  assert.deepEqual(parseTrack({ id: "feature", steps }, { template: withTemplateDone }).done, [{ kind: "archive-sessions" }], "independently of the steps");
  assert.deepEqual(parseTrack({ id: "feature", steps: [...steps, { id: "done", before: [] }] }, { template: withTemplateDone }).done, []);
  assert.equal(parseTrack({ id: "feature", name: "Mine" }, { template: builtinFeature }).done, undefined, "the templates list nothing");
});

test("tracks.list's view of Done's actions carries no prompt or command", () => {
  const track = parseTrack(withDone([{ agent: "Retro", prompt: "Retro" }, { script: "make tidy", minutes: 3 }, { builtin: "archive-workspace" }]));
  const view = trackView(track);
  assert.deepEqual(view.done, [{ kind: "agent", name: "Retro" }, { kind: "command", timeoutMinutes: 3 }, { kind: "archive-workspace" }]);
  assert.ok(trackViewSchema.safeParse(view).success);
  assert.ok(!trackViewSchema.safeParse({ ...view, done: track.done }).success, "the strict view schema refuses a prompt or a command");
});

test("in a template-based file, a prompt-less hook agent the template doesn't have is dropped with a warning; without a template it's an error", () => {
  const builtin = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  const test = { id: "test", name: "Tests & QA", exit: "human", changes: "build", before: [{ agent: "Recorder" }] };
  const { track, problems } = checkTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, test] }, { template: builtin });
  assert.deepEqual(findStep(track!, "test")!.before, []);
  assert.deepEqual(
    problems.filter((p) => p.stepId === "test").map((p) => [p.severity, p.message]),
    [["warning", 'test: the before session "Recorder" has no prompt, and the template has none to inherit; it was left out']],
  );
  assert.throws(() => parseTrack({ id: "mine", name: "Mine", steps: [{ id: "build", name: "Build", prompt: "b" }, test] }), /test: the before session "Recorder" needs a prompt/);
});

test("a placeholder problem in an inherited hook prompt is a warning", () => {
  const builtin = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  const template: PromptedTrack = {
    ...builtin,
    steps: builtin.steps.map((c) => (c.id === "test" ? { ...c, before: [{ kind: "agent", name: "Recorder", prompt: "Record {outcome.gone}" }] } : c)),
  };
  const { track, problems } = checkTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, { id: "test", name: "Tests & QA", exit: "human", changes: "build", before: [{ agent: "Recorder" }] }] }, { template });
  assert.ok(track);
  const hooks = problems.filter((p) => p.stepId === "test");
  assert.deepEqual(hooks.map((p) => p.severity), ["warning"]);
  assert.match(hooks[0]!.message, /\{outcome\.gone\}, which isn't a step/);
  const wholesale = checkTrack({ id: "feature", name: "Mine" }, { template });
  assert.deepEqual(wholesale.problems.filter((p) => p.stepId === "test").map((p) => p.severity), ["warning"], "hooks kept from the template whole");
});

test("a hook prompt written as the template's own text only warns of its problems, as an inherited one does", () => {
  // The editor writes an inherited hook prompt into the file, as it does a step's.
  const builtin = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  const template: PromptedTrack = {
    ...builtin,
    steps: builtin.steps.map((c) => (c.id === "test" ? { ...c, before: [{ kind: "agent", name: "Recorder", prompt: "Record {outcome.gone}" }] } : c)),
  };
  const steps = (prompt: string) => [{ id: "build", name: "Build" }, { id: "test", name: "Tests & QA", exit: "human", changes: "build", before: [{ agent: "Recorder", prompt }] }];
  const written = checkTrack({ id: "feature", steps: steps("Record {outcome.gone}") }, { template });
  assert.ok(written.track);
  assert.deepEqual(written.problems.filter((p) => p.stepId === "test").map((p) => p.severity), ["warning"]);
  const edited = checkTrack({ id: "feature", steps: steps("Record {outcome.gone} now") }, { template });
  assert.deepEqual(edited.problems.filter((p) => p.stepId === "test").map((p) => p.severity), ["error"]);
});

test("a human step can only route done", () => {
  const { track, problems } = checkTrack({ id: "mine", name: "Mine", steps: [{ id: "build", name: "Build", prompt: "b" }, { id: "test", name: "Test", exit: "human", routes: { issues: "build" } }] });
  assert.equal(track, null);
  assert.deepEqual(problems.map((p) => p.message), ["test: a human step can only route done"]);
  assert.ok(parseTrack({ id: "mine", name: "Mine", steps: [{ id: "build", name: "Build", prompt: "b" }, { id: "test", name: "Test", exit: "human", routes: { done: "done" } }] }));
});

test("optional on a human step is fine: it's skipped when every hook it has is skipped", () => {
  const { track, problems } = checkTrack({ id: "mine", name: "Mine", steps: [{ id: "build", name: "Build", prompt: "b" }, { id: "test", name: "Test", exit: "human", optional: true }] });
  assert.ok(track);
  assert.deepEqual(problems, []);
});

test("a script hook, on a step or on Done, can't use an optional command", () => {
  assert.throws(() => parseTrack({ id: "t", name: "T", steps: [{ id: "test", name: "Test", exit: "human", before: [{ script: "{commands.lint?}", name: "Lint" }] }] }), /test: a script can't use the optional \{commands\.lint\?\}/);
  assert.throws(() => parseTrack({ id: "t", name: "T", steps: [{ id: "build", name: "Build", prompt: "b" }, { id: "done", before: [{ script: "{commands.lint?}", name: "Lint" }] }] }), /done: Lint: a script can't use the optional \{commands\.lint\?\}/);
});

test("only a warning from an inherited step or hook prompt says it's inherited", () => {
  const template: PromptedTrack = {
    id: "feature",
    name: "Feature",
    description: "",
    workspace: "worktree",
    steps: [
      { id: "build", name: "Build", agent: true, prompt: "Build {task.titel}" },
      { id: "test", name: "Test", agent: false, exit: "human", before: [{ kind: "agent", name: "QA", prompt: "Check {task.titel}" }] },
    ],
  };
  const file = { id: "feature", steps: [{ id: "build", name: "Build" }, { id: "test", name: "Test", exit: "human", before: [{ agent: "QA" }, { agent: "Recorder" }] }] };
  const { problems } = checkTrack(file, { template });
  assert.deepEqual(
    problems.map((p) => [p.stepId, p.field, p.severity, p.inherited ?? false]),
    [
      ["build", "prompt", "warning", true],
      ["test", "before.0", "warning", true],
      ["test", "before", "warning", false],
    ],
  );
});

// Script steps (FEAT-390): a step whose own work is a command, routed by its exit code.
const buildStep = { id: "build", name: "Build", prompt: "Build it" };
const scriptTrack = (tests: Record<string, unknown>) => ({ id: "ci", name: "CI", steps: [buildStep, { id: "tests", name: "Tests", ...tests }, { id: "review", name: "Review", prompt: "Review it" }] });
const errors = (raw: unknown) => checkTrack(raw).problems.filter((p) => p.severity === "error").map((p) => p.message);

test("a step with script: is a script step, with its time limit and optional, routing every outcome kind", () => {
  const track = parseTrack(scriptTrack({ script: "npm test", minutes: 20, optional: true, routes: { issues: "build" } }));
  const tests = findStep(track, "tests")!;
  assert.deepEqual(tests, { id: "tests", name: "Tests", agent: false, script: { command: "npm test", timeoutMinutes: 20 }, optional: true, routes: { issues: "build" } });
  assert.deepEqual(findStep(parseTrack(scriptTrack({ script: "{commands.test} --ci" })), "tests")!.script, { command: "{commands.test} --ci" });
  assert.deepEqual(errors(scriptTrack({ script: "npm test", routes: { issues: "tests", question: "build", blocked: "review" } })), []);
  assert.deepEqual(errors(scriptTrack({ script: "npm test", exit: "auto", before: [{ agent: "Look", prompt: "Look" }] })), []);
  assert.equal(trackViewSchema.safeParse(trackView(track)).success, true);
});

test("a script step refuses prompt, agent settings, continues, changes, deploy, confirm, in, and an exit other than auto", () => {
  const refused: [Record<string, unknown>, string][] = [
    [{ prompt: "p" }, "tests: prompt and script can't both be set"],
    [{ provider: "claude" }, "tests: provider is not supported on a script step"],
    [{ model: "haiku", provider: "claude" }, "tests: provider is not supported on a script step"],
    [{ mode: "plan" }, "tests: mode is not supported on a script step"],
    [{ effort: "high" }, "tests: effort is not supported on a script step"],
    [{ continues: "build" }, "tests: continues is not supported on a script step"],
    [{ changes: "build" }, "tests: changes is not supported on a script step"],
    [{ deploy: true }, "tests: deploy is not supported on a script step"],
    [{ confirm: true }, "tests: confirm is not supported on a script step"],
    [{ in: "project" }, "tests: in is not supported on a script step"],
    [{ exit: "approve" }, "tests: a script step's exit is auto"],
    [{ exit: "human" }, "tests: a script step's exit is auto"],
  ];
  for (const [keys, message] of refused) assert.ok(errors(scriptTrack({ script: "npm test", ...keys })).includes(message), `${JSON.stringify(keys)}: ${errors(scriptTrack({ script: "npm test", ...keys })).join("; ")}`);
  assert.ok(errors(scriptTrack({ script: "{commands.test?}" })).some((m) => m.startsWith("tests: a script can't use the optional {commands.test?}")));
  assert.ok(errors(scriptTrack({ minutes: 5 })).includes("tests: minutes only go with script"));
});

test("a script step's before hooks are checked like any step's", () => {
  assert.ok(errors(scriptTrack({ script: "npm test", before: [{ builtin: "archive-workspace" }] })).includes("tests: a builtin session runs only in Done's before hooks"));
  assert.ok(errors(scriptTrack({ script: "npm test", before: [{ agent: "Look", prompt: "Look", minutes: 5 }] })).includes("tests: minutes only go with script"));
});

test("a human step's changes can't name a script step, and {outcome.<id>} can read one", () => {
  const raw = { id: "ci", name: "CI", steps: [{ id: "tests", name: "Tests", script: "npm test" }, { id: "check", name: "Check", changes: "tests" }, { id: "review", name: "Review", prompt: "Tests said {outcome.tests}" }] };
  assert.deepEqual(errors(raw), ['check: changes "tests", which has no agent']);
});

test("in a template-based file, script: on a template agent step makes it a script step without the inherited prompt", () => {
  const feature = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  const track = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, { id: "review", name: "Review", script: "npm test" }] }, { template: feature });
  const review = findStep(track, "review")!;
  assert.deepEqual([review.agent, review.prompt, review.inherited, review.script], [false, undefined, undefined, { command: "npm test" }]);
});

// FEAT-426: Feature shows one of each kind of step.

test("Feature runs Build → Run tests → Review: a script step running {commands.test}, optional, issues back to Build", () => {
  const feature = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  assert.deepEqual(feature.steps.map((c) => c.id), ["backlog", "define", "plan", "build", "run-tests", "review", "qa", "test", "deploy", "done"]);
  assert.deepEqual(trackView(feature).steps.find((c) => c.id === "run-tests"), {
    id: "run-tests", name: "Run tests", agent: false, optional: true, script: { command: "{commands.test}" }, routes: { issues: "build" },
  });
});

test("Bug fix and Quick fix keep their steps", () => {
  const ids = (id: string) => BUILTIN_TRACKS.find((t) => t.id === id)!.steps.map((c) => c.id);
  assert.deepEqual(ids("bugfix"), ["backlog", "diagnose", "fix", "review", "qa", "test", "deploy", "done"]);
  assert.deepEqual(ids("quick"), ["backlog", "build", "review", "qa", "test", "deploy", "done"]);
});

test("a customized Feature that lists its own steps gets no Run tests", () => {
  const builtin = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  const track = parseTrack({ id: "feature", steps: [{ id: "build", name: "Build" }, { id: "review", name: "Review" }, { id: "test", name: "Tests & QA", exit: "human", changes: "build" }] }, { template: builtin });
  assert.equal(findStep(track, "run-tests"), undefined);
});

// Merge steps (FEAT-430): a step where the tracker merges the task's PR on its own, on a track that merges on its own.
const mergeTrack = (merge: Record<string, unknown>, track: Record<string, unknown> = { merges: true }) => ({
  id: "deps",
  name: "Deps",
  ...track,
  steps: [buildStep, { id: "merge", name: "Merge", merge: true, routes: { issues: "review" }, ...merge }, { id: "review", name: "Review" }],
});

test("merge: true on a track with merges: true is a merge step, which has its own work and isn't a human step", () => {
  const track = parseTrack(mergeTrack({}));
  assert.equal(track.merges, true);
  const merge = findStep(track, "merge")!;
  assert.deepEqual(merge, { id: "merge", name: "Merge", agent: false, merge: true, routes: { issues: "review" } });
  assert.ok(isMergeStep(merge) && hasOwnWork(merge) && !isHumanStep(merge));
  assert.deepEqual(errors(mergeTrack({ exit: "auto", routes: { done: "review", issues: "review" } })), []);
  assert.equal(trackViewSchema.safeParse(trackView(track)).success, true);
  assert.equal(trackView(track).merges, true);
});

test("a merge step needs a track that merges on its own: without merges: true it's a Track settings error", () => {
  const problems = checkTrack(mergeTrack({}, {})).problems.filter((p) => p.severity === "error");
  assert.deepEqual(problems.map((p) => [p.message, p.stepId, p.field]), [['merges: "merge" is a merge step, which needs the track to merge PRs on its own (merges: true)', undefined, "merges"]]);
});

test("a merge step refuses a prompt, a script, hooks, agent settings, continues, changes, deploy, optional, an exit other than auto and a missing issues route", () => {
  const refused: [Record<string, unknown>, string][] = [
    [{ prompt: "p" }, "merge: prompt is not supported on a merge step"],
    [{ script: "npm test" }, "merge: script is not supported on a merge step"],
    [{ before: [{ agent: "Look", prompt: "Look" }] }, "merge: before is not supported on a merge step"],
    [{ minutes: 5 }, "merge: minutes is not supported on a merge step"],
    [{ confirm: true }, "merge: confirm is not supported on a merge step"],
    [{ in: "project" }, "merge: in is not supported on a merge step"],
    [{ after: [{ agent: "Look", prompt: "Look" }] }, "merge: after is not supported on a merge step"],
    [{ provider: "claude" }, "merge: provider is not supported on a merge step"],
    [{ continues: "build" }, "merge: continues is not supported on a merge step"],
    [{ changes: "build" }, "merge: changes is not supported on a merge step"],
    [{ deploy: true }, "merge: deploy is not supported on a merge step"],
    [{ optional: true }, "merge: optional is not supported on a merge step"],
    [{ exit: "human" }, "merge: a merge step's exit is auto"],
    [{ routes: { done: "review" } }, "merge: a merge step needs an issues route, for a PR it doesn't merge"],
  ];
  for (const [keys, message] of refused) assert.ok(errors(mergeTrack(keys)).includes(message), `${JSON.stringify(keys)}: ${errors(mergeTrack(keys)).join("; ")}`);
  const onBacklog = { id: "deps", name: "Deps", merges: true, steps: [{ id: "backlog", name: "Backlog", merge: true, routes: { issues: "review" } }, buildStep, { id: "review", name: "Review" }] };
  assert.ok(errors(onBacklog).includes("backlog: Backlog can't be a merge step"), errors(onBacklog).join("; "));
});

test("merges can list the authors whose PRs the track merges, and an empty list is an error", () => {
  const track = parseTrack(mergeTrack({}, { merges: { authors: ["app/dependabot"] } }));
  assert.deepEqual(track.merges, { authors: ["app/dependabot"] });
  assert.deepEqual(mergeAuthors(track), ["app/dependabot"]);
  assert.ok(isMergeStep(findStep(track, "merge")!));
  assert.equal(trackViewSchema.safeParse(trackView(track)).success, true);
  assert.equal(mergeAuthors(parseTrack(mergeTrack({}))), null);
  const empty = checkTrack(mergeTrack({}, { merges: { authors: [] } })).problems.filter((p) => p.severity === "error");
  assert.deepEqual(empty.map((p) => [p.field, p.message]), [["merges", "merges: authors lists no one: list the GitHub logins whose PRs it merges, or say merges: true"]]);
});

test("the default track for a new task is never one that merges on its own, whose tasks come only from PRs", () => {
  const deps = parseTrack(mergeTrack({}));
  const quick = parseTrack({ id: "quick", name: "Quick", steps: [buildStep] });
  assert.equal(defaultTrack(trackSource([deps, quick]))?.id, "quick");
  assert.equal(defaultTrack(trackSource([deps])), undefined);
});

test("a track file lists its steps under steps:, and an older file's columns: loads to the same track", () => {
  const steps = [{ id: "fix", name: "Fix", prompt: "Fix it" }, { id: "check", name: "Check", exit: "human" }];
  const track = parseTrack({ id: "bug", name: "Bug", steps });
  assert.deepEqual(track.steps.map((c) => c.id), ["backlog", "fix", "check", "done"]);
  assert.deepEqual(parseTrack({ id: "bug", name: "Bug", columns: steps }), track);
});

test("a track file with both steps: and columns: is refused, naming both keys", () => {
  const steps = [{ id: "fix", name: "Fix", prompt: "Fix it" }];
  const { track, problems } = checkTrack({ id: "bug", name: "Bug", steps, columns: steps });
  assert.equal(track, null);
  assert.deepEqual(problems.map((p) => [p.message, p.severity]), [["a track lists its steps under steps: or columns:, not both", "error"]]);
});

test("a step's shape problem names the key the file used, on the right step", () => {
  const steps = [{ id: "fix", name: "Fix", prompt: "Fix it" }, { id: "check", name: "Check", exit: "sometimes" }];
  const inSteps = checkTrack({ id: "bug", name: "Bug", steps }).problems;
  assert.deepEqual(inSteps.map((p) => [p.stepId, p.field]), [["check", "exit"]]);
  assert.match(inSteps[0]!.message, /^steps\.1\.exit: /);
  const inColumns = checkTrack({ id: "bug", name: "Bug", columns: steps }).problems;
  assert.deepEqual(inColumns.map((p) => [p.stepId, p.field]), [["check", "exit"]]);
  assert.match(inColumns[0]!.message, /^columns\.1\.exit: /);
});

test("a track with no steps says steps: is what's missing", () => {
  assert.throws(() => parseTrack({ id: "bug", name: "Bug" }), /^Error: steps: /);
});

test("a Done entry in the middle of steps: is named by its key and called the last step", () => {
  const { problems } = checkTrack({ id: "bug", name: "Bug", steps: [{ id: "done" }, { id: "fix", name: "Fix", prompt: "Fix it" }] });
  assert.deepEqual(problems.map((p) => p.message), ["steps.0: done must be the last step"]);
});

test("Done's entry under steps: gives Done's actions, and a customized file with neither key follows its template", () => {
  const track = parseTrack({ id: "docs", name: "Docs", steps: [{ id: "draft", name: "Draft", prompt: "Draft it" }, { id: "done", before: [{ builtin: "archive-workspace" }] }] });
  assert.deepEqual(track.done, [{ kind: "archive-workspace" }]);
  const feature = BUILTIN_PROMPTED_TRACKS.find((t) => t.id === "feature")!;
  const customized = parseTrack({ id: "feature", name: "My features" }, { template: feature });
  assert.deepEqual(customized.steps.map((c) => c.id), feature.steps.map((c) => c.id));
});
