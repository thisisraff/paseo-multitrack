import { test } from "node:test";
import assert from "node:assert/strict";
import { sendBackPrompt } from "../server/prompts/send-back.ts";

const pr = { number: 42, url: "https://github.com/o/r/pull/42", state: "draft" as const };
const SKILLS = /\/(tdd|grilling|diagnosing-bugs|pr-review-until-converged)\b|Skill tool/;
const reason = "Main moved: the pager API is gone\nRebuild the pager on the cursor API.";

test("the send-back carries Review's reason verbatim and works test-first on the same PR", () => {
  const prompt = sendBackPrompt({ from: "Review", reason, pr, base: "main", definition: null, workspace: "worktree", checks: "Run the checks" });
  assert.match(prompt, /^## Sent back from Review\n/);
  assert.ok(prompt.includes(reason));
  assert.match(prompt, /update this worktree's branch from it first/);
  assert.match(prompt, /`main`/);
  assert.match(prompt, /test-first/);
  assert.match(prompt, /push to this worktree's branch, so the task's PR \(#42, https:\/\/github\.com\/o\/r\/pull\/42\) updates\. Don't open another PR\./);
  assert.match(prompt, /If the PR has been merged meanwhile, don't push anything: report blocked/);
  assert.match(prompt, /report a question/);
  assert.match(prompt, /Review sent the task back to you\. Its reason and notes:/);
  assert.doesNotMatch(prompt, /too big|in review|new review|goes back/);
  assert.doesNotMatch(prompt, SKILLS);
});

test("on the main checkout, the send-back says nothing about a PR, a push or a branch", () => {
  const prompt = sendBackPrompt({ from: "Review", reason, pr, base: "main", definition: null, workspace: "main", checks: "Run the checks" });
  assert.ok(prompt.includes(reason));
  assert.match(prompt, /test-first/);
  assert.match(prompt, /Commit in the main checkout\./);
  assert.doesNotMatch(prompt, /\bPR\b|push|branch/i);
});

test("the current definition is included only when given", () => {
  assert.doesNotMatch(sendBackPrompt({ from: "Review", reason, pr: null, base: null, definition: null, workspace: "worktree", checks: "Run the checks" }), /## Current definition/);
  const prompt = sendBackPrompt({ from: "Review", reason, pr: null, base: null, definition: "# FEAT-1 Import\n\nUse the cursor API", workspace: "worktree", checks: "Run the checks" });
  assert.match(prompt, /## Current definition[\s\S]*# FEAT-1 Import\n\nUse the cursor API/);
  assert.doesNotMatch(prompt, SKILLS);
});

test("the send-back runs the project's checks it's given, and doesn't say typecheck", () => {
  const checks = "Run the project's checks:\n- Tests: pytest";
  for (const workspace of ["worktree", "main"] as const) {
    const prompt = sendBackPrompt({ from: "Review", reason, pr, base: "main", definition: null, workspace, checks });
    assert.ok(prompt.includes(checks));
    assert.doesNotMatch(prompt, /typecheck/);
  }
});
