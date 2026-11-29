import { test } from "node:test";
import assert from "node:assert/strict";
import { Profiler } from "react";
import { HumanStep } from "../../client/HumanStep.tsx";
import { hookFailurePrefill } from "../../shared/hook-rows.ts";
import { taskRefreshPrRpc, taskRequestChangesRpc } from "../../shared/rpc.ts";
import { THEME, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

const PR = { number: 42, url: "https://github.com/o/r/pull/42", state: "draft" as const };
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

function renderTest(rpc: Parameters<typeof renderWithClient>[1] = {}) {
  let stepRenders = 0;
  const task = taskView({ stepId: "test", workspaceId: "wks_1", pr: PR });
  const result = renderWithClient(
    <Profiler id="step" onRender={() => void stepRenders++}>
      <HumanStep task={task} theme={THEME} onChanged={() => {}} />
    </Profiler>,
    { rpc: [on(taskRequestChangesRpc, () => ({ task: taskView({ stepId: "build" }) })), ...(rpc.rpc ?? [])] },
  );
  return { ...result, renders: () => stepRenders };
}

/** Request changes… opens the form. */
async function openChanges() {
  fireEvent.click(await screen.findByLabelText("Request changes…"));
  return screen.findByLabelText("Requested changes");
}

const type = (text: string) => fireEvent.change(screen.getByLabelText("Requested changes"), { target: { value: text } });

test("typing feedback updates only the text box; the step catches up once typing pauses", async () => {
  const { renders } = renderTest();
  await openChanges();
  await settle();
  const before = renders();
  type("P");
  type("Pa");
  type("Pag");
  type("Page");
  assert.ok(screen.getByDisplayValue("Page"), "every character shows at once");
  assert.ok(disabled("Send to Build"), "the actions wait for a pause");
  const whileTyping = renders() - before;
  await waitFor(() => assert.ok(!disabled("Send to Build")));
  // The step itself re-renders for the pause, not per character (each keystroke still renders the box).
  const stepOnly = renders() - before - whileTyping;
  assert.ok(stepOnly <= 2, `the step re-rendered ${stepOnly} times after the pause`);
});

test("Request changes sends exactly what's in the box, even characters typed just now", async () => {
  const { calls } = renderTest();
  await openChanges();
  type("Pager skips");
  await waitFor(() => assert.ok(!disabled("Send to Build")));
  type("Pager skips the last page");
  fireEvent.click(await screen.findByLabelText("Send to Build"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.request-changes")));
  assert.equal((calls.find((c) => c.method === "task.request-changes")!.input as { feedback: string }).feedback, "Pager skips the last page");
  await waitFor(() => assert.ok(!screen.queryByDisplayValue("Pager skips the last page"), "cleared once sent"));
});

test("sending changes shows a loader", async () => {
  let release: () => void = () => {};
  renderTest({
    rpc: [
      on(taskRequestChangesRpc, () => new Promise((resolve) => (release = () => resolve({ task: taskView({ stepId: "build" }) })))),
    ],
  });
  await openChanges();
  type("Broken");
  await waitFor(() => assert.ok(!disabled("Send to Build")));
  fireEvent.click(await screen.findByLabelText("Send to Build"));
  assert.ok(await screen.findByText("Sending…"));
  release();
  await waitFor(() => assert.ok(!screen.queryByText("Sending…")));
});

test("Request changes… opens the form under the step, naming where the changes go; the step's button drops to secondary", async () => {
  renderTest();
  assert.ok(!screen.queryByLabelText("Requested changes"));
  const fill = (label: string) => (screen.getByLabelText(label) as unknown as { style: { backgroundColor: string } }).style.backgroundColor;
  const filled = fill(await screen.findByLabelText("Done with Tests & QA").then(() => "Done with Tests & QA"));
  await openChanges();
  assert.ok(screen.getByText("Request changes"));
  assert.ok(screen.getByText(/Skip Review/));
  assert.ok(fill("Done with Tests & QA") !== filled, "Send is the one filled button now");
  assert.ok(!screen.queryByLabelText("Request changes…"));
  fireEvent.click(screen.getByLabelText("Cancel"));
  assert.ok(screen.getByLabelText("Request changes…"));
});

test("on Tests & QA with a PR, Merge is the main action and Done without merging sits beside it, with no helper sentence", async () => {
  const task = taskView({ stepId: "test", workspaceId: "wks_1", pr: { ...PR, state: "open" } });
  renderWithClient(<HumanStep task={task} theme={THEME} onChanged={() => {}} />);
  assert.ok(await screen.findByLabelText("Merge PR #42"));
  assert.ok(screen.getByLabelText("Done without merging"));
  assert.ok(!screen.queryByText(/PR stays open/));
});

const disabled = (label: string) => (screen.getByLabelText(label) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true";

test("while Tests & QA's hook has failed, Done with and Merge PR are gone and Request changes opens with the hook's report", async () => {
  const lint = { position: 1, total: 1, name: "Lint", kind: "command" as const, state: "failed" as const, detail: "exit 1", agentId: null, run: { id: "dpl_1", kind: "action" as const, state: "failed" as const, command: "npm run lint", startedAt: "", finishedAt: "", exitCode: 1, reason: null, outputTail: "2 problems" } };
  const task = taskView({ stepId: "test", workspaceId: "wks_1", pr: { ...PR, state: "open" }, wrapup: lint });
  renderWithClient(<HumanStep task={task} theme={THEME} onChanged={() => {}} seed={hookFailurePrefill(lint, null)} />, { rpc: [on(taskRequestChangesRpc, () => ({ task }))] });
  assert.ok(!screen.queryByLabelText(/Done with/));
  assert.ok(!screen.queryByLabelText(/Merge PR/));
  const box = (await openChanges()) as unknown as { value: string };
  assert.equal(box.value, "Lint failed (exit 1):\n\n```\n2 problems\n```\n");
});

const REBASE = "Ask Build to rebase";
const OPEN = { ...PR, state: "open" as const };
const conflicting = (over: Parameters<typeof taskView>[0] = {}) => taskView({ stepId: "test", workspaceId: "wks_1", pr: OPEN, prConflictsWith: "main", ...over });

test("a PR that conflicts makes Ask Build to rebase the step's main action, in Merge's place", async () => {
  renderWithClient(<HumanStep task={conflicting()} theme={THEME} onChanged={() => {}} />);
  assert.ok(await screen.findByLabelText(REBASE));
  assert.ok(!screen.queryByLabelText(/Merge PR/));
  assert.ok(screen.getByLabelText("Done without merging"));
  assert.ok(screen.getByLabelText("Request changes…"));
});

test("the rebase asks GitHub again, then asks Build to rebase onto GitHub's base", async () => {
  const task = conflicting();
  const { calls } = renderWithClient(<HumanStep task={task} theme={THEME} onChanged={() => {}} />, {
    rpc: [on(taskRefreshPrRpc, () => ({ task, error: null })), on(taskRequestChangesRpc, () => ({ task: taskView({ stepId: "build" }) }))],
  });
  fireEvent.click(await screen.findByLabelText(REBASE));
  await waitFor(() => assert.ok(calls.some((c) => c.method === taskRequestChangesRpc.name)));
  assert.deepEqual(calls.map((c) => c.method).filter((m) => m.startsWith("task.r")), [taskRefreshPrRpc.name, taskRequestChangesRpc.name]);
  const input = calls.find((c) => c.method === taskRequestChangesRpc.name)!.input as { resolveConflicts: boolean; base: string; feedback: string };
  assert.equal(input.resolveConflicts, true);
  assert.equal(input.base, "main");
  assert.match(input.feedback, /#42/);
});

test("while it's asking, the rebase reads Asking… and the step's other buttons wait", async () => {
  renderWithClient(<HumanStep task={conflicting()} theme={THEME} onChanged={() => {}} />, { rpc: [on(taskRefreshPrRpc, () => new Promise(() => {}))] });
  assert.ok(!disabled("Done without merging") && !disabled("Request changes…"));
  fireEvent.click(await screen.findByLabelText(REBASE));
  assert.ok(await screen.findByText("Asking…"));
  assert.ok(disabled("Done without merging"));
  assert.ok(disabled("Request changes…"));
});

test("a PR that merges cleanly by the time you ask starts nothing, brings Merge back, and says so for a few seconds", async () => {
  const clean = conflicting({ prConflictsWith: null });
  const { calls, rerender } = renderWithClient(<HumanStep task={conflicting()} theme={THEME} onChanged={() => {}} />, {
    rpc: [on(taskRefreshPrRpc, () => ({ task: clean, error: null })), on(taskRequestChangesRpc, () => ({ task: taskView() }))],
  });
  fireEvent.click(await screen.findByLabelText(REBASE));
  assert.ok(await screen.findByText("PR #42 merges cleanly now"));
  rerender(<HumanStep task={clean} theme={THEME} onChanged={() => {}} />);
  assert.ok(screen.getByLabelText("Merge PR #42"));
  assert.ok(!calls.some((c) => c.method === taskRequestChangesRpc.name));
  await waitFor(() => assert.ok(!screen.queryByText("PR #42 merges cleanly now")), { timeout: 5000 });
});

test("a PR merged or closed by the time you ask starts no rebase, even with its last-known conflicts kept", async () => {
  for (const state of ["merged", "closed"] as const) {
    const { calls, unmount } = renderWithClient(<HumanStep task={conflicting()} theme={THEME} onChanged={() => {}} />, {
      rpc: [on(taskRefreshPrRpc, () => ({ task: conflicting({ pr: { ...OPEN, state } }), error: null })), on(taskRequestChangesRpc, () => ({ task: taskView() }))],
    });
    fireEvent.click(await screen.findByLabelText(REBASE));
    await waitFor(() => assert.ok(calls.some((c) => c.method === taskRefreshPrRpc.name)));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(!calls.some((c) => c.method === taskRequestChangesRpc.name));
    assert.ok(!screen.queryByText("PR #42 merges cleanly now"));
    unmount();
  }
});

test("a failed look-up shows its error and starts no rebase", async () => {
  const task = conflicting();
  const { calls } = renderWithClient(<HumanStep task={task} theme={THEME} onChanged={() => {}} />, {
    rpc: [on(taskRefreshPrRpc, () => ({ task, error: "gh isn't signed in" })), on(taskRequestChangesRpc, () => ({ task }))],
  });
  fireEvent.click(await screen.findByLabelText(REBASE));
  assert.ok(await screen.findByText(/gh isn't signed in/));
  assert.ok(!calls.some((c) => c.method === taskRequestChangesRpc.name));
});
