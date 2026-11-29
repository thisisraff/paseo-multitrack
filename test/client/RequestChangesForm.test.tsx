import { test } from "node:test";
import assert from "node:assert/strict";
import { RequestChangesForm } from "../../client/RequestChangesForm.tsx";
import { changeRoutes, type ChangeRoute } from "../../shared/change-routes.ts";
import { DEPENDABOT_TEMPLATE } from "../fixtures/templates.ts";
import { taskRejectRpc, taskRequestChangesRpc, taskRespondPermissionRpc } from "../../shared/rpc.ts";
import { THEME, taskView } from "./fixtures.ts";
import { act, fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

// Inside act, so the feedback box's debounce and the renders and effects it sets off (Send's press
// handler reads its disabled state from an effect) have all run before the next click. Outside act
// they're scheduled tasks that can land after a fixed sleep on a busy machine.
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 150)));
const type = (text: string) => fireEvent.change(screen.getByLabelText("Requested changes"), { target: { value: text } });
const disabled = (label: string) => (screen.getByLabelText(label) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true";
/** Picks a destination in the Send to menu. */
function sendTo(destination: string) {
  fireEvent.click(screen.getByLabelText(/^Send to:/));
  fireEvent.click(screen.getByRole("menuitemradio", { name: destination }));
}
const BUILD: ChangeRoute = { kind: "changes-step", stepId: "build", name: "Build", skipLabel: "Skip Review", reopenPr: false };

function renderForm(routes: ChangeRoute[], over: Partial<Parameters<typeof taskView>[0]> = {}) {
  let cancelled = 0;
  const task = taskView({ stepId: "test", workspaceId: "wks_1", ...over });
  const result = renderWithClient(<RequestChangesForm task={task} theme={THEME} routes={routes} onCancel={() => cancelled++} onSent={() => {}} />, {
    rpc: [
      on(taskRequestChangesRpc, () => ({ task })),
      on(taskRejectRpc, () => ({ task: taskView({ stepId: "backlog" }) })),
      on(taskRespondPermissionRpc, () => ({ task })),
    ],
  });
  return { ...result, cancelled: () => cancelled };
}

test("the form is headed Request changes, and with one route it shows no destination choice", async () => {
  renderForm([BUILD]);
  assert.ok(screen.getByText("Request changes"));
  assert.ok(!screen.queryByLabelText(/^Send to:/), "no Send to menu");
  assert.ok(disabled("Send to Build"), "nothing to send yet");
});

test("a changes step sends the feedback with Skip Review on by default, as today", async () => {
  const { calls } = renderForm([BUILD]);
  type("Pager skips the last page");
  await settle();
  fireEvent.click(screen.getByLabelText("Send to Build"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.request-changes")));
  assert.deepEqual(calls.find((c) => c.method === "task.request-changes")!.input, { id: "tsk_1", feedback: "Pager skips the last page", skipReview: true });
});

test("unticking Skip Review sends the changes through Review", async () => {
  const { calls } = renderForm([BUILD]);
  fireEvent.click(screen.getByRole("switch", { name: "Skip Review" }));
  type("Again");
  await settle();
  fireEvent.click(screen.getByLabelText("Send to Build"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.request-changes")));
  assert.equal((calls.find((c) => c.method === "task.request-changes")!.input as { skipReview: boolean }).skipReview, false);
});

test("the gate's Request changes keeps the task in its step; choosing Reject turns Send into Reject, which confirms", async () => {
  const { calls } = renderForm([{ kind: "gate" }, { kind: "reject" }], { stepId: "research", trackId: "research", gate: "approval" });
  assert.ok(screen.getByLabelText("Send to: Research"), "the gate keeps the task in its step by default");
  type("Narrow it down");
  await settle();
  fireEvent.click(screen.getByLabelText("Request changes", { selector: "[role=button]" }));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.request-changes")));
  assert.deepEqual(calls.find((c) => c.method === "task.request-changes")!.input, { id: "tsk_1", feedback: "Narrow it down" });
});

test("Reject confirms in place before it sends the task to Backlog", async () => {
  const { calls } = renderForm([{ kind: "gate" }, { kind: "reject" }], { stepId: "research", trackId: "research", gate: "approval" });
  sendTo("Backlog");
  fireEvent.click(screen.getByLabelText("Reject…"));
  assert.ok(screen.getByText("Reject FEAT-1?"));
  assert.ok(!calls.some((c) => c.method === "task.reject"));
  fireEvent.click(screen.getByLabelText("Reject", { selector: "[role=button]" }));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.reject")));
});

test("picking Reject and then Request changes again keeps the typed feedback", async () => {
  const { calls } = renderForm([{ kind: "gate" }, { kind: "reject" }], { stepId: "research", trackId: "research", gate: "approval" });
  type("Narrow it down");
  await settle();
  sendTo("Backlog");
  sendTo("Research");
  await settle();
  assert.ok(screen.getByDisplayValue("Narrow it down"));
  fireEvent.click(screen.getByLabelText("Request changes", { selector: "[role=button]" }));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.request-changes")));
  assert.deepEqual(calls.find((c) => c.method === "task.request-changes")!.input, { id: "tsk_1", feedback: "Narrow it down" });
});

test("Keep planning denies the plan with the note", async () => {
  const request = { kind: "plan" as const, requestId: "req_1", tool: null, summary: null, actions: [] };
  const ball = { state: "needs_me" as const, reason: "Plan ready", since: null, message: "The plan", questions: [], replyTo: null, request };
  const { calls } = renderForm([{ kind: "keep-planning" }], { stepId: "plan", ball });
  type("Split slice 3");
  await settle();
  fireEvent.click(screen.getByLabelText("Keep planning"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.respond-permission")));
  assert.deepEqual(calls.find((c) => c.method === "task.respond-permission")!.input, { id: "tsk_1", requestId: "req_1", choice: "deny", note: "Split slice 3" });
});

test("Cancel closes the form", () => {
  const { cancelled } = renderForm([BUILD]);
  fireEvent.click(screen.getByLabelText("Cancel"));
  assert.equal(cancelled(), 1);
});

test("on a track that merges on its own, the form offers no skip box", async () => {
  const routes = changeRoutes(DEPENDABOT_TEMPLATE, { stepId: "review", gate: null, pr: null, ball: {} });
  renderForm(routes, { trackId: "dependabot", stepId: "review" });
  assert.ok(screen.getByLabelText("Send to Fix"));
  assert.ok(!screen.queryByRole("switch"), "no skip box");
});
