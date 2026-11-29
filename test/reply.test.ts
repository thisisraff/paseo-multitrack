import { test } from "node:test";
import assert from "node:assert/strict";
import { choicesFor, promptAnswers, recommendedAnswers, replyMessage } from "../shared/reply.ts";
import type { Question } from "../shared/questions.ts";

test("a reply lists each answered question by its number, and leaves out the unanswered ones", () => {
  const answers = [
    { choices: ["Postgres"], text: "" },
    { choices: [], text: "" },
    { choices: [], text: "  Keep it for a release  " },
    { choices: ["Discuss"], text: "the naming" },
  ];
  assert.equal(replyMessage(answers), "Answers to your questions:\n1. Postgres\n3. Keep it for a release\n4. Discuss: the naming");
  assert.equal(replyMessage([{ choices: [], text: " " }, { choices: [], text: "" }]), null, "nothing answered");
});

const question = (recommended: string | null, labels: string[]): Question => ({ text: "Which?", recommended, options: labels.map((label) => ({ label, description: null })) });

test("a question's choices are its options, with the recommended one marked", () => {
  const marked = (q: Question) => choicesFor(q).map((c) => (c.recommended ? `${c.label} (recommended)` : c.label));
  assert.deepEqual(marked(question("postgres ", ["SQLite", "Postgres"])), ["SQLite", "Postgres (recommended)"], "equal, ignoring case and spaces");
  assert.deepEqual(marked(question("B: it's simpler", ["A", "B", "B2"])), ["A", "B (recommended)", "B2"], "the label, then a separator");
  assert.deepEqual(marked(question("B2 — faster", ["B", "B2"])), ["B", "B2 (recommended)"], "a label that's a prefix of another isn't matched without a separator");
  assert.deepEqual(marked(question("Every session, whatever the provider", ["Every session", "Codex only"])), ["Every session (recommended)", "Codex only"], "a comma after the label");
  assert.deepEqual(marked(question("Every session(whatever the provider)", ["Every session", "Codex only"])), ["Every session (recommended)", "Codex only"], "a parenthesis after the label");
  assert.deepEqual(marked(question("Keep both", ["Merge", "Overwrite"])), ["Keep both (recommended)", "Merge", "Overwrite"], "an unmatched recommendation comes first");
  assert.deepEqual(marked(question("Yes, do it", [])), ["Yes, do it (recommended)"]);
  assert.deepEqual(choicesFor(question(null, [])), [], "only a text field");
});

test("accepting all recommended picks each question's recommended choice, and keeps what's typed", () => {
  const questions = [question("Postgres", ["SQLite", "Postgres"]), question(null, ["A", "B"]), question("Keep both", ["Merge"])];
  const current = [{ choices: ["SQLite"], text: "for now" }, { choices: ["B"], text: "" }, { choices: [], text: "" }];
  assert.deepEqual(recommendedAnswers(questions, current), [{ choices: ["Postgres"], text: "for now" }, { choices: ["B"], text: "" }, { choices: ["Keep both"], text: "" }]);
});

test("a prompt's answers are keyed by each question's header, and every question needs one", () => {
  const answers = [{ choices: ["Postgres"], text: "" }, { choices: ["Lint", "Tests"], text: "" }, { choices: ["Other"], text: "keep v1" }];
  assert.deepEqual(promptAnswers(["DB", "Checks", "API"], answers), { answers: { DB: "Postgres", Checks: "Lint, Tests", API: "Other: keep v1" } });
  assert.deepEqual(promptAnswers(["DB", "Checks"], [answers[0]!, { choices: [], text: " " }]), { error: "Answer every question: the prompt takes them all at once." });
});
