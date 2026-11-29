import type { PullRequest } from "./pull-request.ts";

/**
 * What the agent that wrote the code gets when you request changes from a human step (Tests & QA).
 * Sent on its own to the continued session, or appended to the step's prompt for a fresh agent.
 * Runs unattended on any provider, so it names no skills (decision 23).
 *
 * `followUp` (the PR has merged, as it usually has by Deploy): a merged PR gets the changes
 * in a new draft PR off the updated base instead of refusing them.
 */
export function changeRequestPrompt({
  humanStepName,
  feedback,
  pr,
  base,
  followUp = false,
  workspace = "worktree",
  checks,
}: {
  humanStepName: string;
  feedback: string;
  pr: PullRequest | null;
  base: string | null;
  followUp?: boolean;
  /** A main-checkout track's task has no branch or PR of its own. */
  workspace?: "worktree" | "main";
  /** The `project-checks` library prompt, rendered for the task's project. */
  checks: string;
}): string {
  const target = base?.trim() || "the branch this worktree branched off";
  const prName = pr ? `the task's PR (#${pr.number}, ${pr.url})` : "the task's PR";
  const followUpTitle = pr ? `"Follow-up to #${pr.number}: <what changed>"` : `"Follow-up: <what changed>"`;
  const lines = [`## Changes requested in ${humanStepName}`, "", `The developer tested this task's work in ${humanStepName} and requests the changes below.`, "", feedback.trim(), ""];
  const testFirst = `Make them test-first: for each behaviour change, write a test that fails, then make it pass. Before you finish:\n\n${checks}\n`;
  if (workspace === "main") {
    lines.push(testFirst, "Commit in the main checkout.", "When you're done, report done with what changed and how you checked it.");
    return lines.join("\n");
  }
  if (followUp && pr?.state === "merged") {
    lines.push(
      `PR #${pr.number} (${pr.url}) has merged. Update this worktree's branch from \`${target}\` first (fetch, then merge or rebase onto it).`,
      testFirst,
      `Commit and push, then open a new draft PR from this branch against \`${target}\` titled ${followUpTitle}, and mention #${pr.number} in its description.`,
      "When you're done, report done with what changed, the new PR, and how you checked it.",
    );
    return lines.join("\n");
  }
  lines.push(testFirst, `Commit and push to this worktree's branch, so ${prName} updates. Don't open another PR.`);
  if (pr?.state === "closed") {
    lines.push(
      `${prName} was closed without merging. Reopen it (\`gh pr reopen ${pr.number}\`). If it can't be reopened, open a new draft PR from this branch against \`${target}\`.`,
    );
  }
  lines.push(
    followUp
      ? `If the PR has been merged meanwhile, update this branch from \`${target}\` and open a new draft PR against \`${target}\` titled ${followUpTitle} instead.`
      : "If the PR has been merged meanwhile, don't push anything: report blocked and say that it merged.",
    "When you're done, report done with what changed and how you checked it.",
  );
  return lines.join("\n");
}

/**
 * What you ask for when Merge PR finds conflicts with the base: stored as the run's feedback (the
 * timeline, QA's `{feedback}`). How to resolve them is `conflictResolutionPrompt`'s.
 */
export function rebaseFeedback({ prNumber, baseBranch }: { prNumber: number; baseBranch: string }): string {
  return `PR #${prNumber} conflicts with \`${baseBranch}\`, so it can't merge.`;
}

/**
 * What the agent that wrote the code gets for a conflict resolution: rebase, check, push, and judge
 * the result with a verdict line `conflictVerdict` reads. Runs unattended on any provider (decision 23).
 */
export function conflictResolutionPrompt({ humanStepName, feedback, base, checks }: { humanStepName: string; feedback: string; base: string | null; checks: string }): string {
  const target = base?.trim() || "the branch this worktree branched off";
  return [
    `## Conflict resolution requested in ${humanStepName}`,
    "",
    feedback.trim(),
    "",
    `1. Fetch, then rebase this branch onto \`origin/${target}\`. Resolve each conflict so both sides' changes survive, rather than taking one side wholesale.`,
    `2. Check the result, and fix what the resolution broke.\n\n${checks}\n`,
    "3. Push with `git push --force-with-lease`.",
    "4. Judge your resolution. It is trivial only if every conflict was mechanical (renumbering, import lists, adjacent edits that don't interact) and no behaviour changed on either side. Anything else needs re-review. Write one line of reasoning per conflicted file.",
    "5. Report done. The message starts with a line that is exactly `Verdict: trivial` or `Verdict: needs re-review`, then a one-line summary of what you resolved, then the per-file reasoning.",
    "",
    "If you can't resolve the conflicts safely, or the checks still fail, don't push: report blocked with the reason. If the PR has been merged meanwhile, don't push anything: report blocked and say that it merged.",
  ].join("\n");
}

const VERDICT_LINE = /^verdict:\s*(.+?)\s*$/i;

/**
 * Reads a conflict resolution's `done` message: trivial only for an exact `Verdict: trivial` line, so a
 * missing or unreadable verdict needs re-review. `summary` is the message without the verdict line.
 */
export function conflictVerdict(message: string | null): { trivial: boolean; summary: string } {
  const lines = (message ?? "").split("\n");
  // Markdown emphasis around the line doesn't make it a different verdict.
  const verdicts = lines.map((l) => VERDICT_LINE.exec(l.replace(/[*`#]/g, "").trim())?.[1]);
  const at = verdicts.findIndex((v) => v !== undefined);
  if (at < 0) return { trivial: false, summary: lines.join("\n").trim() };
  return { trivial: verdicts[at]!.toLowerCase() === "trivial", summary: lines.filter((_, i) => i !== at).join("\n").trim() };
}
