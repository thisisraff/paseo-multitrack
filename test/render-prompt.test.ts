import { test } from "node:test";
import assert from "node:assert/strict";
import { promptParts, renderPrompt, type PromptValues } from "../shared/tracks.ts";
import { BUILTIN_TRACKS } from "./fixtures/templates.ts";

const feature = BUILTIN_TRACKS.find((t) => t.id === "feature")!;
const base: PromptValues = { key: "FEAT-1", title: "T", description: "D", prevOutcome: null, base: "main", outcomes: {} };
const QA = { command: "serve --port 4100", url: "http://127.0.0.1:4100/", notes: "Sign in." };

test("{commands.<name>} renders a bare command's line, and an app's whole entry", () => {
  const out = renderPrompt("Lint: {commands.lint}\nApp:\n{commands.qa}", feature, { ...base, commands: { lint: { command: "npm run lint" }, qa: QA } });
  assert.equal(out, "Lint: npm run lint\nApp:\n- Start command (run it in the worktree): `serve --port 4100`\n- URL to open once the app answers: http://127.0.0.1:4100/\n- Notes from the developer:\n\nSign in.");
});

test("a command the project lacks says so", () => {
  assert.equal(renderPrompt("{commands.lint}", feature, base), "(this project defines no lint command; add one to .paseo/multitrack.yaml)");
});

test("{round} and {feedback} render this session's round and feedback", () => {
  const values = { ...base, commands: { qa: QA }, round: 2, feedback: "Pager skips" };
  assert.equal(renderPrompt("{round}|{feedback}", feature, values), "2|Pager skips");
  assert.equal(renderPrompt("{round}|{feedback}", feature, base), "1|(none: this is the first round, or the task came back without feedback)");
});

test("{hooks} reads what the session was given, and (this step has no hooks) without it", () => {
  const values = { key: "FEAT-1", title: "T", description: "", prevOutcome: null, base: null, outcomes: {} };
  assert.equal(renderPrompt("{hooks}", BUILTIN_TRACKS[0]!, { ...values, hooks: "- Lint: passed" }), "- Lint: passed");
  assert.equal(renderPrompt("{hooks}", BUILTIN_TRACKS[0]!, values), "(this step has no hooks)");
});

test("{prompts.<name>} is the project's text, with the placeholders and prompts inside it filled", () => {
  const values = { ...base, prompts: { deploy: "Deploy {task.key} with {commands.lint}; see {prompts.other}.", other: "{task.title}" }, commands: { lint: { command: "npm run lint" } } };
  assert.equal(renderPrompt("Plan: {prompts.deploy}", feature, values), "Plan: Deploy FEAT-1 with npm run lint; see T.");
});

test("a prompt the project lacks says so", () => {
  assert.equal(renderPrompt("{prompts.deploy}", feature, base), "(this project defines no deploy prompt, and the prompt library has none; add one to .paseo/multitrack.yaml or the prompt library, or check the name)");
});

test("{prompts.x} in the task's description stays as written", () => {
  assert.equal(renderPrompt("{task.description}", feature, { ...base, description: "{prompts.deploy}", prompts: { deploy: "no" } }), "{prompts.deploy}");
});

test("an optional {commands.<name>?} renders the command when it's set, and (none set) otherwise", () => {
  assert.equal(renderPrompt("Tests: {commands.test?}", feature, { ...base, commands: { test: { command: "pytest" } } }), "Tests: pytest");
  assert.equal(renderPrompt("Tests: {commands.test?}", feature, base), "Tests: (none set)");
});

test("an optional command inside a project prompt renders too", () => {
  assert.equal(renderPrompt("{prompts.check}", feature, { ...base, prompts: { check: "Run {commands.lint?}" } }), "Run (none set)");
});

test("a marked render tells each placeholder's value apart, and its parts join back to the plain prompt", () => {
  const values = { ...base, key: "FEAT-1", title: "Import" };
  const marked = renderPrompt("Work on {task.key}: {task.title}.", feature, { ...values, mark: true });
  assert.deepEqual(promptParts(marked), [
    { text: "Work on " },
    { text: "FEAT-1", placeholder: "{task.key}" },
    { text: ": " },
    { text: "Import", placeholder: "{task.title}" },
    { text: "." },
  ]);
  assert.equal(promptParts(marked).map((p) => p.text).join(""), renderPrompt("Work on {task.key}: {task.title}.", feature, values));
  assert.deepEqual(promptParts("no placeholders"), [{ text: "no placeholders" }]);
});

test("{task.description} ends with the definition version when one is given, and not otherwise", () => {
  assert.equal(renderPrompt("{task.description}", feature, { ...base, definitionVersion: 3 }), "D\n\n(Definition version 3.)");
  assert.equal(renderPrompt("{task.description}", feature, base), "D");
});
