import { test } from "node:test";
import assert from "node:assert/strict";
import { HumanStep } from "../../client/HumanStep.tsx";
import { RunMerge } from "../../client/MergeStep.tsx";
import { mergePrepareRpc, mergeStartRpc, taskCompleteStepRpc, taskRequestChangesRpc, type MergeConfirmation } from "../../shared/rpc.ts";
import { THEME, taskView } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

const SHA = "0123456789abcdef0123456789abcdef01234567";

const CONFIRMATION: MergeConfirmation = {
  prNumber: 42,
  title: "Add playlist import",
  url: "https://github.com/o/r/pull/42",
  headBranch: "task/playlist-import",
  baseBranch: "main",
  headSha: SHA,
  method: "merge",
  checks: "Ready to merge",
  warnings: [],
  blockedReason: null,
  conflicts: false,
  deletesBranch: true,
  mergeStep: false,
};

const PR = { number: 42, url: "https://github.com/o/r/pull/42", state: "open" as const };

function renderTest(confirmation: MergeConfirmation = CONFIRMATION, start: () => never | { task: ReturnType<typeof taskView> } = () => ({ task: taskView({ stepId: "deploy" }) })) {
  const task = taskView({ stepId: "test", workspaceId: "wks_1", pr: PR });
  return renderWithClient(<HumanStep task={task} theme={THEME} onChanged={() => {}} />, {
    rpc: [
      on(mergePrepareRpc, () => confirmation),
      on(mergeStartRpc, start),
      on(taskCompleteStepRpc, () => ({ task: taskView({ stepId: "deploy" }) })),
      on(taskRequestChangesRpc, () => ({ task: taskView({ stepId: "build" }) })),
    ],
  });
}

test("with \"Delete the branch after merging\" off, the confirmation says the branch is kept", async () => {
  renderTest({ ...CONFIRMATION, deletesBranch: false });
  fireEvent.click(await screen.findByLabelText("Merge PR #42"));
  assert.ok(await screen.findByText(/The branch is kept\./));
  assert.ok(!screen.queryByText(/Deletes /));
});

test("an open PR in Tests & QA offers Merge PR, with Done without merging and Request changes… beside it", async () => {
  renderTest();
  assert.ok(await screen.findByLabelText("Merge PR #42"));
  assert.ok(screen.getByLabelText("Done without merging"));
  assert.ok(screen.getByLabelText("Request changes…"));
  assert.ok(!screen.queryByText(/Moves on without merging/), "no helper sentence");
});

test("Merge PR confirms in place with one line of what it does, and Merge sends the sha you saw", async () => {
  const { calls } = renderTest();
  fireEvent.click(await screen.findByLabelText("Merge PR #42"));
  assert.ok(await screen.findByText("Merge PR #42 into main?"));
  assert.ok(screen.getByText("Merges at 0123456. Deletes task/playlist-import on GitHub."), "one line of what it does");
  fireEvent.click(screen.getByLabelText("Merge"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "merge.start")));
  assert.deepEqual(calls.find((c) => c.method === "merge.start")!.input, { id: "tsk_1", headSha: SHA, baseBranch: "main", method: "merge" });
});

test("after a merge moves the task to Deploy, the prompt is gone and Deploy's own step shows", async () => {
  const merged = taskView({ stepId: "deploy", workspaceId: "wks_1", pr: { ...PR, state: "merged" } });
  const { calls, rerender } = renderWithClient(<HumanStep task={taskView({ stepId: "test", workspaceId: "wks_1", pr: PR })} theme={THEME} onChanged={() => {}} />, {
    rpc: [
      on(mergePrepareRpc, () => CONFIRMATION),
      on(mergeStartRpc, () => ({ task: merged })),
    ],
  });
  fireEvent.click(await screen.findByLabelText("Merge PR #42"));
  fireEvent.click(await screen.findByLabelText("Merge"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "merge.start")));
  rerender(<HumanStep task={merged} theme={THEME} onChanged={() => {}} />);
  await screen.findByLabelText("PR merged · Done with Deploy");
  assert.ok(!screen.queryByText("Merge PR #42 into main?"));
});

test("a PR with conflicts can't be merged: the reason shows and Merge is disabled", async () => {
  const { calls } = renderTest({ ...CONFIRMATION, checks: "Conflicts", blockedReason: "Conflicts with main: rebase first" });
  fireEvent.click(await screen.findByLabelText("Merge PR #42"));
  assert.ok(await screen.findByText("Conflicts with main: rebase first"));
  fireEvent.click(screen.getByLabelText("Merge"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!calls.some((c) => c.method === "merge.start"));
});

test("a PR with conflicts offers to have Build rebase it, which requests the changes and closes the confirmation", async () => {
  const { calls } = renderTest({ ...CONFIRMATION, checks: "Conflicts", blockedReason: "Conflicts with main: rebase first", conflicts: true });
  fireEvent.click(await screen.findByLabelText("Merge PR #42"));
  fireEvent.click(await screen.findByLabelText("Ask Build to rebase"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "task.request-changes")));
  const input = calls.find((c) => c.method === "task.request-changes")!.input as { id: string; feedback: string; skipReview?: boolean; resolveConflicts?: boolean; base?: string };
  assert.equal(input.id, "tsk_1");
  assert.equal(input.base, "main", "the PR's base on GitHub, to rebase onto");
  assert.match(input.feedback, /PR #42 conflicts with `main`/);
  assert.equal(input.resolveConflicts, true, "a conflict resolution, whose verdict decides the route back");
  assert.equal(input.skipReview, undefined);
  await waitFor(() => assert.ok(!screen.queryByText("Merge PR #42 into main?")));
});

test("a PR without conflicts offers no rebase", async () => {
  renderTest();
  fireEvent.click(await screen.findByLabelText("Merge PR #42"));
  assert.ok(await screen.findByText("Merge PR #42 into main?"));
  assert.ok(!screen.queryByLabelText("Ask Build to rebase"));
});

test("warnings show but don't block", async () => {
  renderTest({ ...CONFIRMATION, warnings: ["Checks failing or required reviews missing: GitHub may refuse"] });
  fireEvent.click(await screen.findByLabelText("Merge PR #42"));
  assert.ok(await screen.findByText("Checks failing or required reviews missing: GitHub may refuse"));
});

test("a refused merge shows gh's words in the confirmation, and Cancel closes it", async () => {
  renderTest(CONFIRMATION, () => {
    throw new Error("Head branch was modified. Review and try the merge again.");
  });
  fireEvent.click(await screen.findByLabelText("Merge PR #42"));
  fireEvent.click(await screen.findByLabelText("Merge"));
  assert.ok(await screen.findByText(/Head branch was modified/));
  fireEvent.click(screen.getByLabelText("Cancel"));
  await waitFor(() => assert.ok(!screen.queryByText("Merge PR #42 into main?")));
  assert.ok(screen.getByLabelText("Merge PR #42"));
  assert.ok(!screen.queryByText(/Head branch was modified/), "the error goes with it");
});

test("after a refused merge the verb reads Try merge again", async () => {
  renderTest(CONFIRMATION, () => {
    throw new Error("Head branch was modified. Review and try the merge again.");
  });
  fireEvent.click(await screen.findByLabelText("Merge PR #42"));
  fireEvent.click(await screen.findByLabelText("Merge"));
  assert.ok(await screen.findByLabelText("Try merge again"));
});

test("a merged PR keeps PR merged · Done with Tests & QA, and no Merge PR", async () => {
  renderWithClient(<HumanStep task={taskView({ stepId: "test", pr: { ...PR, state: "merged" } })} theme={THEME} onChanged={() => {}} />, { rpc: [] });
  assert.ok(await screen.findByLabelText("PR merged · Done with Tests & QA"));
  assert.ok(!screen.queryByLabelText("Merge PR #42"));
});

// --- Run Merge (FEAT-460): a merge step that didn't run, merged once you confirm ---

function renderRunMerge(confirmation: MergeConfirmation) {
  const task = taskView({ stepId: "merge", workspaceId: "wks_1", pr: PR });
  return renderWithClient(<RunMerge task={task} theme={THEME} />, {
    rpc: [on(mergePrepareRpc, () => confirmation), on(mergeStartRpc, () => ({ task: taskView({ stepId: "done" }) }))],
  });
}

test("Run Merge confirms what merges, into what, at which commit, and that nobody looks at it after, then merges at that commit", async () => {
  const { calls } = renderRunMerge({ ...CONFIRMATION, mergeStep: true });
  fireEvent.click(await screen.findByLabelText("Run Merge…"));
  assert.ok(await screen.findByText("Merge PR #42 into main?"));
  assert.ok(screen.getByText("Merges PR #42 into main at 0123456. Nobody looks at it after."));
  fireEvent.click(screen.getByLabelText("Merge"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "merge.start")));
  assert.deepEqual(calls.find((c) => c.method === "merge.start")!.input, { id: "tsk_1", headSha: SHA, baseBranch: "main", method: "merge" });
});

test("Run Merge shows the merge step's refusal in its confirmation, and Merge is disabled", async () => {
  const { calls } = renderRunMerge({ ...CONFIRMATION, mergeStep: true, blockedReason: "no step judged this PR" });
  fireEvent.click(await screen.findByLabelText("Run Merge…"));
  assert.ok(await screen.findByText("no step judged this PR"));
  fireEvent.click(screen.getByLabelText("Merge"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!calls.some((c) => c.method === "merge.start"));
});
