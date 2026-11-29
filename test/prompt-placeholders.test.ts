import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMAND_CHIP, matchPlaceholders, openPlaceholder, placeholderChips, placeholderProblems, renderScript, scriptPlaceholderProblems, valuesNeeded } from "../shared/prompt-placeholders.ts";

const steps = [
  { id: "backlog", name: "Backlog", agent: false },
  { id: "plan", name: "Plan", agent: true },
  { id: "build", name: "Build", agent: true },
  { id: "test", name: "Test", agent: false },
  { id: "done", name: "Done", agent: false },
];

test("an unknown placeholder is reported on its line, with a did-you-mean when one is close", () => {
  const problems = placeholderProblems("Do it.\n\n# {task.key} {task.titel}\n{prev.outcom}", steps, "build");
  assert.deepEqual(
    problems.map((p) => [p.line, p.message, p.suggestion]),
    [
      [3, "build: prompt uses {task.titel}, which isn't a placeholder", "{task.title}"],
      [4, "build: prompt uses {prev.outcom}, which isn't a placeholder", "{prev.outcome}"],
    ],
  );
});

test("{outcome.<id>} must name an agent step of the track", () => {
  const problems = placeholderProblems("{outcome.plna}\n{outcome.test}\n{outcome.plan}", steps, "build");
  assert.deepEqual(
    problems.map((p) => [p.line, p.message, p.suggestion]),
    [
      [1, "build: prompt uses {outcome.plna}, which isn't a step", "{outcome.plan}"],
      [2, "build: prompt uses {outcome.test}, but Test is a human step, which reports no outcome", undefined],
    ],
  );
});

test("braces that don't start with task., prev. or outcome. are left alone, so code samples stay legal", () => {
  assert.deepEqual(placeholderProblems("Return { done: done } or {kind} or {opener.id}", steps, "build"), []);
});

test("nothing close enough gets no suggestion", () => {
  assert.equal(placeholderProblems("{task.somethingelse}", steps, "build")[0]!.suggestion, undefined);
});

test("chips offer the task placeholders, {prev.outcome}, and {outcome.<id>} for agent steps only", () => {
  assert.deepEqual(placeholderChips(steps).map((c) => c.text), [
    "{task.key}",
    "{task.title}",
    "{task.description}",
    "{task.base}",
    "{task.attachments}",
    "{prev.outcome}",
    "{round}",
    "{feedback}",
    "{hooks}",
    "{outcome.plan}",
    "{outcome.build}",
    "{commands.test?}",
    "{commands.lint?}",
    "{commands.name}",
    "{prompts.name}",
  ]);
});

test("each placeholder belongs to a group: the task, this run, reports or project", () => {
  const groups = Object.fromEntries(placeholderChips(steps).map((c) => [c.text, c.group]));
  assert.deepEqual(groups, {
    "{task.key}": "The task",
    "{task.title}": "The task",
    "{task.description}": "The task",
    "{task.base}": "The task",
    "{task.attachments}": "The task",
    "{prev.outcome}": "This run",
    "{round}": "This run",
    "{feedback}": "This run",
    "{hooks}": "This run",
    "{outcome.plan}": "Reports",
    "{outcome.build}": "Reports",
    "{commands.test?}": "Project",
    "{commands.lint?}": "Project",
    "{commands.name}": "Project",
    "{prompts.name}": "Project",
  });
});

test("every chip says in a line what it gives, and the commands and prompts chips insert with the name ready to type", () => {
  const chips = placeholderChips(steps);
  for (const chip of chips) assert.ok(chip.description && !chip.description.includes("\n"), chip.text);
  assert.equal(chips.find((c) => c.text === "{outcome.plan}")!.description, "Plan's latest report");
  for (const text of ["{commands.name}", "{prompts.name}"]) {
    const chip = chips.find((c) => c.text === text)!;
    assert.equal(text.slice(...chip.select!), "name");
  }
  assert.deepEqual(COMMAND_CHIP.text, "{commands.name}");
});

test("any prompt may use {round}, {feedback}, the {qa.*} aliases and {commands.<any name>}", () => {
  assert.deepEqual(placeholderProblems("{round} {feedback} {commands.lint} {commands.anything-2}", steps, "build"), []);
});

test("a misspelt scope gets a did-you-mean; a bad command name is reported", () => {
  const problems = placeholderProblems("{commandz.lint}\n{commands.Lint}", steps, "build");
  assert.deepEqual(
    problems.map((p) => [p.line, p.message, p.suggestion]),
    [
      [1, "build: prompt uses {commandz.lint}, which isn't a placeholder", "{commands.lint}"],
      [2, "build: prompt uses {commands.Lint}, but command names are lowercase letters, digits and dashes", undefined],
    ],
  );
});

test("a prompt needs the commands it names", () => {
  assert.deepEqual(valuesNeeded("Run {commands.lint}, then {commands.test} and {commands.lint} again").commands, ["lint", "test"]);
  assert.deepEqual(valuesNeeded("Round {round}"), { commands: [], optional: [], prompts: [] });
});

test("a prompt needs the project prompts it names, and the commands inside them once they're in", () => {
  assert.deepEqual(valuesNeeded("Plan: {prompts.deploy} and {prompts.deploy}"), { commands: [], optional: [], prompts: ["deploy"] });
  assert.deepEqual(valuesNeeded("{prompts.deploy} {commands.lint}", { deploy: "Run {commands.ship}, not {prompts.x}", x: "{commands.y}" }), { commands: ["ship", "y", "lint"], optional: [], prompts: ["deploy"] });
});

test("{prompts.<name>} passes for any valid name; a bad name is reported, and {prompt.x} gets a did-you-mean", () => {
  assert.deepEqual(placeholderProblems("{prompts.deploy} {prompts.any-2}", steps, "build"), []);
  assert.deepEqual(
    placeholderProblems("{prompts.Deploy}\n{prompt.deploy}", steps, "build").map((p) => [p.line, p.message, p.suggestion]),
    [
      [1, "build: prompt uses {prompts.Deploy}, but prompt names are lowercase letters, digits and dashes", undefined],
      [2, "build: prompt uses {prompt.deploy}, which isn't a placeholder", "{prompts.deploy}"],
    ],
  );
});

test("a script's {commands.x} is that command's line only, its port already filled; anything else stays as written", () => {
  const commands = { lint: { command: "npm run lint" }, qa: { command: "npm run dev -- --port 51234", url: "http://127.0.0.1:51234/", notes: "Sign in" } };
  assert.equal(renderScript("{commands.lint} && {commands.qa} {task.key}", commands), "npm run lint && npm run dev -- --port 51234 {task.key}");
  assert.equal(renderScript("npm test", {}), "npm test");
});

test("{hooks} is a placeholder in step and hook prompts, and {hoks} gets a did-you-mean", () => {
  assert.deepEqual(placeholderProblems("Checks: {hooks}", [], "build"), []);
  const [typo] = placeholderProblems("Checks: {hoks}", [], "build");
  assert.equal(typo?.suggestion, "{hooks}");
});

test("{commands.<name>?} is a valid optional command: needed only as optional, never as required", () => {
  assert.deepEqual(placeholderProblems("Run {commands.test?} and {commands.lint?}", steps, "build"), []);
  assert.deepEqual(valuesNeeded("Run {commands.test?}, then {commands.lint}"), { commands: ["lint"], optional: ["test"], prompts: [] });
  assert.deepEqual(valuesNeeded("{prompts.check}", { check: "{commands.test?}" }), { commands: [], optional: ["test"], prompts: ["check"] });
  assert.deepEqual(valuesNeeded("{prompts.qa}", { qa: "{prompts.steps}", steps: "{prompts.app}", app: "{commands.qa}" }), { commands: ["qa"], optional: [], prompts: ["qa"] });
});

test("a script can't use an optional command", () => {
  assert.deepEqual(scriptPlaceholderProblems("{commands.test?} && {commands.lint}"), ["a script can't use the optional {commands.test?}: write {commands.test}, and optional: true on the hook to skip it without one"]);
});

test("chips offer the optional test and lint commands", () => {
  const chips = placeholderChips(steps).map((c) => c.text);
  assert.ok(chips.includes("{commands.test?}") && chips.includes("{commands.lint?}"));
});

test("the removed {qa.*} names are errors that name their replacement", () => {
  assert.deepEqual(placeholderProblems("{qa.app} {qa.round} {qa.feedback}", steps, "qa").map((p) => p.message), [
    "qa: prompt uses {qa.app}, which was removed: use {commands.qa}",
    "qa: prompt uses {qa.round}, which was removed: use {round}",
    "qa: prompt uses {qa.feedback}, which was removed: use {feedback}",
  ]);
});

test("a query narrows the placeholders by their name: {out gives prev.outcome and every outcome", () => {
  const chips = placeholderChips(steps);
  assert.deepEqual(matchPlaceholders(chips, "{out").map((c) => c.text), ["{prev.outcome}", "{outcome.plan}", "{outcome.build}"]);
  assert.deepEqual(matchPlaceholders(chips, "TITLE").map((c) => c.text), ["{task.title}"]);
  assert.equal(matchPlaceholders(chips, "").length, chips.length);
});

test("the placeholder being typed is the { before the cursor and what follows it, until a space or }", () => {
  assert.deepEqual(openPlaceholder("Plan: {out", 10), { start: 6, query: "out" });
  assert.deepEqual(openPlaceholder("Plan: {", 7), { start: 6, query: "" });
  assert.deepEqual(openPlaceholder("Plan: {outcome.plan} and", 24), null);
  assert.deepEqual(openPlaceholder("{out more", 9), null);
  assert.deepEqual(openPlaceholder("{task.ti}", 8), { start: 0, query: "task.ti" });
});
