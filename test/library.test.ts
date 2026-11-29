import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PROMPT_DEPTH, expandPrompts } from "../shared/library.ts";

test("library prompts expand up to three levels from the step's own text", () => {
  const prompts = { a: "A[{prompts.b}]", b: "B[{prompts.c}]", c: "C" };
  assert.equal(MAX_PROMPT_DEPTH, 3);
  assert.deepEqual(expandPrompts("Step: {prompts.a}", prompts), { text: "Step: A[B[C]]", missing: [], problems: [] });
});

test("a fourth level stays as written and is a problem", () => {
  const out = expandPrompts("{prompts.a}", { a: "{prompts.b}", b: "{prompts.c}", c: "{prompts.d}", d: "D" });
  assert.equal(out.text, "{prompts.d}");
  assert.deepEqual(out.missing, []);
  assert.equal(out.problems.length, 1);
  assert.match(out.problems[0]!, /\{prompts\.d\}.*more than 3 levels/);
});

test("a loop stays as written and is a problem", () => {
  const out = expandPrompts("{prompts.a}", { a: "A {prompts.b}", b: "B {prompts.a}" });
  assert.equal(out.text, "A B {prompts.a}");
  assert.equal(out.problems.length, 1);
  assert.match(out.problems[0]!, /a → b → a/);
});

test("a prompt that names itself is a loop", () => {
  const out = expandPrompts("{prompts.a}", { a: "A {prompts.a}" });
  assert.equal(out.text, "A {prompts.a}");
  assert.match(out.problems[0]!, /a → a/);
});

test("a name the map lacks is missing and says so, at any level", () => {
  const out = expandPrompts("{prompts.a} {prompts.x}", { a: "{prompts.y}" });
  assert.equal(out.text, "(this project defines no y prompt, and the prompt library has none; add one to .paseo/multitrack.yaml or the prompt library, or check the name) (this project defines no x prompt, and the prompt library has none; add one to .paseo/multitrack.yaml or the prompt library, or check the name)");
  assert.deepEqual(out.missing, ["y", "x"]);
  assert.deepEqual(out.problems, []);
});

test("the same prompt twice side by side isn't a loop", () => {
  assert.deepEqual(expandPrompts("{prompts.a}{prompts.a}", { a: "A" }), { text: "AA", missing: [], problems: [] });
});

test("keepMissing leaves a name the map lacks as written, for a preview without a project", () => {
  const out = expandPrompts("{prompts.a} then {prompts.deploy}", { a: "A {prompts.qa}" }, { keepMissing: true });
  assert.deepEqual(out, { text: "A {prompts.qa} then {prompts.deploy}", missing: ["qa", "deploy"], problems: [] });
});
