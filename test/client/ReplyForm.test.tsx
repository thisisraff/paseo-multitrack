import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { ReplyForm } from "../../client/Questions.tsx";
import { replyDrafts } from "../../client/reply-drafts.ts";
import { taskAnswerQuestionsRpc, type TaskView } from "../../shared/rpc.ts";
import { THEME, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor, type RpcFake } from "./render.tsx";

const questions = [
  { text: "Which DB?", recommended: "Postgres", options: [{ label: "SQLite", description: null }, { label: "Postgres", description: "We run it already" }] },
  { text: "Keep the old API?", recommended: null, options: [] },
  { text: "Rename it?", recommended: "Yes, to Importer", options: [{ label: "No", description: null }] },
];

const asking = (over: Partial<TaskView["ball"]> = {}) =>
  taskView({ id: "tsk_1", stepId: "define", ball: { state: "needs_me", reason: "Agent asked a question", since: null, message: null, questions, replyTo: "message", ...over } });

function renderForm(task = asking(), rpc: RpcFake[] = [on(taskAnswerQuestionsRpc, () => ({ task: asking({ questions: [], replyTo: null }) }))]) {
  let changed = 0;
  const result = renderWithClient(<ReplyForm task={task} theme={THEME} onChanged={() => changed++} />, { rpc });
  return { ...result, changed: () => changed };
}

// Drafts outlive a render, as they should, so each test starts without one.
beforeEach(() => replyDrafts.clear("tsk_1"));

const disabled = (label: string) => (screen.getByLabelText(label) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true";

const answerCall = (calls: { method: string; input: unknown }[]) => calls.find((c) => c.method === "task.answer-questions")?.input;

test("each question offers its choices as rows, the recommended one tagged and descriptions inline", () => {
  renderForm();
  for (const label of ["SQLite", "Postgres (recommended)", "Yes, to Importer (recommended)", "No"]) assert.ok(screen.getByLabelText(label), label);
  assert.equal(screen.getAllByText("Recommended").length, 2);
  assert.ok(screen.getByText("We run it already"));
  assert.ok(screen.getByLabelText("Other answer to question 2"), "a question without choices only has its text field");
  assert.ok(!screen.queryByLabelText("Keep the old API? (recommended)"));
});

test("Other answer… reveals its text field", () => {
  renderForm();
  assert.ok(!screen.queryByLabelText("Other answer to question 1"));
  fireEvent.click(screen.getByLabelText("Type another answer to question 1"));
  assert.ok(screen.getByLabelText("Other answer to question 1"));
});

test("the form counts the answered questions", () => {
  renderForm();
  assert.ok(screen.getByText("0 of 3 answered"));
  fireEvent.click(screen.getByLabelText("SQLite"));
  fireEvent.change(screen.getByLabelText("Other answer to question 2"), { target: { value: "Keep it" } });
  assert.ok(screen.getByText("2 of 3 answered"));
});

test("asked to, the form focuses the first unanswered question's first option", () => {
  const { unmount } = renderWithClient(<ReplyForm task={asking()} theme={THEME} onChanged={() => {}} autoFocus />);
  assert.ok((globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === screen.getByLabelText("SQLite"));
  unmount();
  replyDrafts.set("tsk_1", JSON.stringify(["message", questions]), [{ choices: ["SQLite"], text: "" }, { choices: [], text: "" }, { choices: [], text: "" }]);
  renderWithClient(<ReplyForm task={asking()} theme={THEME} onChanged={() => {}} autoFocus />);
  assert.ok((globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement === screen.getByLabelText("Other answer to question 2"));
});

test("picking a choice and typing, then Send reply, sends the answers with the questions as seen", async () => {
  const { calls, changed } = renderForm();
  assert.ok(disabled("Send reply"), "nothing answered yet");
  fireEvent.click(screen.getByLabelText("Postgres (recommended)"));
  fireEvent.change(screen.getByLabelText("Other answer to question 2"), { target: { value: "Keep it a release" } });
  fireEvent.click(screen.getByLabelText("No"));
  fireEvent.click(screen.getByLabelText("Type another answer to question 3"));
  fireEvent.change(screen.getByLabelText("Other answer to question 3"), { target: { value: "not yet" } });
  fireEvent.click(screen.getByLabelText("Send reply"));
  await waitFor(() => assert.ok(answerCall(calls)));
  assert.deepEqual(answerCall(calls), {
    id: "tsk_1",
    questions,
    answers: [{ choices: ["Postgres"], text: "" }, { choices: [], text: "Keep it a release" }, { choices: ["No"], text: "not yet" }],
  });
  await waitFor(() => assert.equal(changed(), 1));
});

test("a single-choice question picks one choice at a time, and a second tap clears it", async () => {
  const { calls } = renderForm();
  fireEvent.click(screen.getByLabelText("SQLite"));
  fireEvent.click(screen.getByLabelText("Postgres (recommended)"));
  fireEvent.click(screen.getByLabelText("No"));
  fireEvent.click(screen.getByLabelText("No"));
  fireEvent.click(screen.getByLabelText("Send reply"));
  await waitFor(() => assert.ok(answerCall(calls)));
  assert.deepEqual((answerCall(calls) as { answers: unknown }).answers, [{ choices: ["Postgres"], text: "" }, { choices: [], text: "" }, { choices: [], text: "" }]);
});

test("a refused reply shows why, keeps the answers, and refreshes", async () => {
  const { changed } = renderForm(asking(), [on(taskAnswerQuestionsRpc, () => Promise.reject(new Error("The agent isn't waiting on these questions anymore.")))]);
  fireEvent.change(screen.getByLabelText("Other answer to question 2"), { target: { value: "Keep it" } });
  fireEvent.click(screen.getByLabelText("Send reply"));
  assert.ok(await screen.findByText(/isn't waiting on these questions anymore/));
  assert.ok(screen.getByDisplayValue("Keep it"));
  assert.equal(changed(), 1);
});

test("while the reply sends, its controls are disabled", async () => {
  let release: () => void = () => {};
  renderForm(asking(), [on(taskAnswerQuestionsRpc, () => new Promise((resolve) => (release = () => resolve({ task: asking() }))))]);
  fireEvent.change(screen.getByLabelText("Other answer to question 2"), { target: { value: "Keep it" } });
  fireEvent.click(screen.getByLabelText("Send reply"));
  await waitFor(() => assert.ok(disabled("Send reply")));
  assert.ok(disabled("SQLite"));
  assert.equal((screen.getByLabelText("Other answer to question 2") as unknown as { readOnly: boolean }).readOnly, true);
  release();
});

test("Use recommended picks every recommended choice without sending, and each can still be changed", async () => {
  const { calls } = renderForm();
  fireEvent.click(screen.getByLabelText("Use the recommended answers"));
  assert.ok(!answerCall(calls), "it only fills the answers");
  assert.ok(!screen.queryByText(/Longer reply/), "no chat line");
  fireEvent.click(screen.getByLabelText("No"));
  fireEvent.click(screen.getByLabelText("Send reply"));
  await waitFor(() => assert.ok(answerCall(calls)));
  assert.deepEqual((answerCall(calls) as { answers: unknown }).answers, [{ choices: ["Postgres"], text: "" }, { choices: [], text: "" }, { choices: ["No"], text: "" }]);
});

test("a draft reply survives a refresh and a remount for the same questions, and is dropped once they change", () => {
  const { rerender, unmount } = renderForm();
  fireEvent.change(screen.getByLabelText("Other answer to question 2"), { target: { value: "Keep it" } });
  rerender(<ReplyForm task={asking()} theme={THEME} onChanged={() => {}} />);
  assert.ok(screen.getByDisplayValue("Keep it"), "a refreshed task with the same questions");
  unmount();

  const again = renderForm();
  assert.ok(screen.getByDisplayValue("Keep it"), "the detail and the panel share the draft");
  again.rerender(<ReplyForm task={asking({ questions: questions.slice(1) })} theme={THEME} onChanged={() => {}} />);
  assert.ok(!screen.queryByDisplayValue("Keep it"), "other questions");
  again.rerender(<ReplyForm task={asking()} theme={THEME} onChanged={() => {}} />);
  assert.ok(!screen.queryByDisplayValue("Keep it"), "the old draft is gone");
});

test("a sent reply's draft is cleared", async () => {
  renderForm();
  fireEvent.change(screen.getByLabelText("Other answer to question 2"), { target: { value: "Keep it" } });
  fireEvent.click(screen.getByLabelText("Send reply"));
  await waitFor(() => assert.ok(!screen.queryByDisplayValue("Keep it")));
});

const promptQuestions = [
  { text: "Which DB?", recommended: null, options: [{ label: "SQLite", description: null }, { label: "Postgres", description: null }] },
  { text: "Which checks?", recommended: null, options: [{ label: "Lint", description: null }, { label: "Tests", description: null }], multiSelect: true },
];

test("a prompt's reply waits for every question, and a multi-select question takes several choices", async () => {
  const { calls } = renderForm(asking({ questions: promptQuestions, replyTo: "prompt" }));
  fireEvent.click(screen.getByLabelText("Postgres"));
  assert.ok(disabled("Send reply"), "one question still unanswered");
  assert.ok(screen.getByText("Answer every question to send."));
  fireEvent.click(screen.getByLabelText("Lint"));
  fireEvent.click(screen.getByLabelText("Tests"));
  fireEvent.click(screen.getByLabelText("Send reply"));
  await waitFor(() => assert.ok(answerCall(calls)));
  assert.deepEqual((answerCall(calls) as { answers: unknown }).answers, [{ choices: ["Postgres"], text: "" }, { choices: ["Lint", "Tests"], text: "" }]);
});
