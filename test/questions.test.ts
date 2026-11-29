import { test } from "node:test";
import assert from "node:assert/strict";
import { questionSummary, readQuestions, type Question } from "../shared/questions.ts";

const q = (text: string): Question => ({ text, recommended: "Yes", options: [] });

test("a question summary shows the first lines as plain text, and counts the rest", () => {
  const questions = [q("Use **Postgres**?\nIt's what we run."), q("Keep `v1`?"), q("Rename it?"), q("Ship today?"), q("Tell the team?")];
  assert.deepEqual(questionSummary(questions, 3), { lines: ["Use Postgres?", "Keep v1?", "Rename it?"], more: 2 });
  assert.deepEqual(questionSummary(questions.slice(0, 2), 3), { lines: ["Use Postgres?", "Keep v1?"], more: 0 });
  assert.deepEqual(questionSummary([], 1), { lines: [], more: 0 });
});

test("a reported question's own leading number is dropped, since every surface numbers the list", () => {
  const texts = ["1. Live ticking?", "**2.** Sort oldest first?", "**3. Balls.** Show a time?", "4) Rename it?", "10 apples or 3?", "2026 plan?", "2026. Revenue target?"];
  const read = readQuestions(texts.map((text) => ({ text })));
  assert.ok("questions" in read);
  assert.deepEqual(read.questions.map((x) => x.text), ["Live ticking?", "Sort oldest first?", "**Balls.** Show a time?", "Rename it?", "10 apples or 3?", "2026 plan?", "2026. Revenue target?"]);
});

test("a question's recommendation is a flag on one of its options, stored as that option's label", () => {
  const options = [{ label: "Real Codex check", description: "Codex differs.", recommended: true }, { label: "Unit tests only" }];
  const read = readQuestions([{ text: "How do we check Codex?", options }, { text: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }]);
  assert.ok("questions" in read);
  assert.deepEqual(read.questions, [
    { text: "How do we check Codex?", recommended: "Real Codex check", options: [{ label: "Real Codex check", description: "Codex differs." }, { label: "Unit tests only", description: null }] },
    { text: "Ship it?", recommended: null, options: [{ label: "Yes", description: null }, { label: "No", description: null }] },
  ]);
});

test("a question without options keeps a free recommendation", () => {
  const read = readQuestions([{ text: "Ship it?", recommended: "Yes, today" }]);
  assert.ok("questions" in read);
  assert.equal(read.questions[0]!.recommended, "Yes, today");
});

test("a question with options refuses two flagged options, and a recommendation of its own", () => {
  const two = readQuestions([{ text: "How?" }, { text: "Which?", options: [{ label: "A", recommended: true }, { label: "B", recommended: true }] }]);
  assert.deepEqual(two, { error: "Question 2: mark only one option with `recommended: true`." });
  // What agents still holding the old tool schema send: the recommendation as text beside the options.
  const own = readQuestions([{ text: "Which?", recommended: "A. A one-time transition at v30", options: [{ label: "A. Transition at exactly v30" }, { label: "B" }] }]);
  assert.deepEqual(own, { error: "Question 1: mark the recommended option with `recommended: true`; put your reasoning in its description." });
});

test("an option sent as a plain string gets the option's shape, which names recommended: true", () => {
  const read = readQuestions([{ text: "Which?", options: ["A", "B"] }]);
  assert.ok("error" in read);
  assert.match(read.error, /Question 1: an option is \{ label, description\?, recommended\? \}/);
});

test("every shape error of the questions list mentions recommended: true", () => {
  for (const raw of ["Which?", [{ text: "Which?", options: "A, B" }], [{ text: "Which?", options: ["A"] }]]) {
    const read = readQuestions(raw);
    assert.ok("error" in read, JSON.stringify(raw));
    assert.match(read.error, /recommended: true/);
  }
});

test("two options with the same label, once trimmed and in any case, are refused, naming the question", () => {
  const read = readQuestions([{ text: "How?" }, { text: "Which?", options: [{ label: "A" }, { label: " a " }] }]);
  assert.ok("error" in read);
  assert.match(read.error, /^Question 2: /);
  assert.match(read.error, /label/);
});
