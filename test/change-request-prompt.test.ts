import { test } from "node:test";
import assert from "node:assert/strict";
import { changeRequestPrompt, conflictResolutionPrompt, conflictVerdict, rebaseFeedback } from "../shared/change-request-prompt.ts";
import type { PrState } from "../shared/pull-request.ts";

const pr = (state: PrState) => ({ number: 42, url: "https://github.com/o/r/pull/42", state });
const SKILLS = /\/(tdd|grilling|diagnosing-bugs|pr-review-until-converged)\b|Skill tool/;

test("the prompt carries the feedback, works test-first on the same PR, and invokes no skills", () => {
  for (const current of [null, pr("draft"), pr("open"), pr("closed")]) {
    const prompt = changeRequestPrompt({ humanStepName: "Test", feedback: "Pager skips the last page", pr: current, base: "main", checks: "Run the checks" });
    assert.match(prompt, /^## Changes requested in Test\n/);
    assert.match(prompt, /Pager skips the last page/);
    assert.match(prompt, /test-first/);
    assert.match(prompt, /push to this worktree's branch/);
    assert.match(prompt, /If the PR has been merged meanwhile, don't push anything: report blocked/);
    assert.doesNotMatch(prompt, SKILLS);
  }
});

test("on the main checkout, the change request says nothing about a PR, a push or a branch", () => {
  for (const followUp of [false, true]) {
    const prompt = changeRequestPrompt({ humanStepName: "Decide", feedback: "Cover the cache too", pr: null, base: null, followUp, workspace: "main", checks: "Run the checks" });
    assert.match(prompt, /Cover the cache too/);
    assert.match(prompt, /test-first/);
    assert.match(prompt, /Commit in the main checkout\./);
    assert.doesNotMatch(prompt, /\bPR\b|push|branch/i);
  }
});

test("an open PR isn't asked to be reopened", () => {
  assert.doesNotMatch(changeRequestPrompt({ humanStepName: "Test", feedback: "x", pr: pr("open"), base: "main", checks: "Run the checks" }), /reopen/i);
});

test("from Deploy, a merged PR gets a follow-up PR: update from the base, test-first, push, open a new draft PR", () => {
  const prompt = changeRequestPrompt({ humanStepName: "Deploy", feedback: "The reload broke the sidebar", pr: pr("merged"), base: "main", followUp: true, checks: "Run the checks" });
  assert.match(prompt, /^## Changes requested in Deploy\n/);
  assert.match(prompt, /The reload broke the sidebar/);
  assert.match(prompt, /PR #42 \(https:\/\/github\.com\/o\/r\/pull\/42\) has merged/);
  assert.match(prompt, /Update this worktree's branch from `main`/);
  assert.match(prompt, /test-first/);
  assert.match(prompt, /open a new draft PR from this branch against `main` titled "Follow-up to #42/);
  assert.doesNotMatch(prompt, /Don't open another PR/);
  assert.doesNotMatch(prompt, /report blocked/);
  assert.doesNotMatch(prompt, SKILLS);
});

test("from Deploy before the merge, a merge meanwhile leads to the follow-up PR instead of blocking", () => {
  const prompt = changeRequestPrompt({ humanStepName: "Deploy", feedback: "x", pr: pr("open"), base: "main", followUp: true, checks: "Run the checks" });
  assert.match(prompt, /push to this worktree's branch/);
  assert.match(prompt, /If the PR has been merged meanwhile, update this branch from `main` and open a new draft PR against `main` titled "Follow-up to #42/);
  assert.doesNotMatch(prompt, /report blocked/);
});

test("the follow-up wording appears only when asked for", () => {
  for (const current of [null, pr("open"), pr("merged")]) {
    assert.doesNotMatch(changeRequestPrompt({ humanStepName: "Test", feedback: "x", pr: current, base: "main", checks: "Run the checks" }), /Follow-up to/);
  }
});

test("the rebase request names the PR and its base", () => {
  const feedback = rebaseFeedback({ prNumber: 42, baseBranch: "main" });
  assert.match(feedback, /^PR #42 conflicts with `main`/);
  assert.doesNotMatch(feedback, SKILLS);
});

test("the conflict resolution prompt rebases onto the base, tests, pushes with a lease, judges, and invokes no skills", () => {
  const feedback = rebaseFeedback({ prNumber: 42, baseBranch: "release/2" });
  const prompt = conflictResolutionPrompt({ humanStepName: "Tests & QA", feedback, base: "release/2", checks: "Run pytest" });
  assert.match(prompt, /^## Conflict resolution requested in Tests & QA\n/);
  assert.match(prompt, /PR #42 conflicts with `release\/2`/);
  assert.match(prompt, /rebase this branch onto `origin\/release\/2`/);
  assert.match(prompt, /fix what the resolution broke\.\n\nRun pytest\n/);
  assert.match(prompt, /git push --force-with-lease/);
  assert.match(prompt, /mechanical \(renumbering, import lists, adjacent edits that don't interact\) and no behaviour changed/);
  assert.match(prompt, /`Verdict: trivial` or `Verdict: needs re-review`/);
  assert.match(prompt, /one line of reasoning per conflicted file/);
  assert.match(prompt, /report blocked/);
  assert.doesNotMatch(prompt, SKILLS);
});

test("the conflict verdict is trivial only for an exact verdict line; anything else needs re-review", () => {
  const cases: [string | null, boolean][] = [
    ["Verdict: trivial\nRenumbered decision 52", true],
    ["**Verdict: trivial**\nRenumbered decision 52", true],
    ["`Verdict: Trivial`\nRenumbered decision 52", true],
    ["## verdict: TRIVIAL\nRenumbered decision 52", true],
    ["Rebased onto main.\nVerdict: trivial\nRenumbered decision 52", true],
    ["Verdict: needs re-review\nThe pager changed", false],
    ["Verdict: mostly trivial\nRenumbered", false],
    ["The verdict: trivial, I think", false],
    ["Resolved the conflicts", false],
    ["", false],
    [null, false],
  ];
  for (const [message, trivial] of cases) assert.equal(conflictVerdict(message).trivial, trivial, String(message));
});

test("the conflict verdict's summary is the message without its verdict line", () => {
  assert.equal(conflictVerdict("**Verdict: trivial**\nRenumbered decision 52\n- DESIGN.md: renumbered").summary, "Renumbered decision 52\n- DESIGN.md: renumbered");
  assert.equal(conflictVerdict("Resolved the conflicts").summary, "Resolved the conflicts");
  assert.equal(conflictVerdict(null).summary, "");
});

test("every rework block runs the project's checks it's given, and none says typecheck", () => {
  const checks = "Run the project's checks:\n- Tests: pytest";
  const prompts = [
    changeRequestPrompt({ humanStepName: "Test", feedback: "x", pr: pr("open"), base: "main", checks }),
    changeRequestPrompt({ humanStepName: "Test", feedback: "x", pr: pr("merged"), base: "main", followUp: true, checks }),
    changeRequestPrompt({ humanStepName: "Test", feedback: "x", pr: null, base: null, workspace: "main", checks }),
    conflictResolutionPrompt({ humanStepName: "Test", feedback: "x", base: "main", checks }),
  ];
  for (const prompt of prompts) {
    assert.ok(prompt.includes(checks), prompt);
    assert.doesNotMatch(prompt, /typecheck/);
  }
});
