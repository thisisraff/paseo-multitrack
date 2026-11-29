import type { PullRequest } from "../../shared/pull-request.ts";

/**
 * What the step that wrote the code gets when a later step (Review, QA) sends the task back (decision 47). Sent on
 * its own to the continued session, or appended to the step's prompt for a fresh agent. Runs
 * unattended on any provider, so it names no skills (decision 23).
 *
 * `definition`: the card as it is now, for a continued session whose copy may be stale. A fresh
 * agent already reads the card in its step prompt, so it gets none.
 */
export function sendBackPrompt({
  from,
  reason,
  pr,
  base,
  definition,
  workspace = "worktree",
  checks,
}: {
  from: string;
  reason: string;
  pr: PullRequest | null;
  base: string | null;
  definition: string | null;
  /** A main-checkout track's task has no branch or PR of its own. */
  workspace?: "worktree" | "main";
  /** The `project-checks` library prompt, rendered for the task's project. */
  checks: string;
}): string {
  const target = base?.trim() || "the branch this worktree branched off";
  const prName = pr ? `the task's PR (#${pr.number}, ${pr.url})` : "the task's PR";
  const lines = [
    `## Sent back from ${from}`,
    "",
    `${from} sent the task back to you. Its reason and notes:`,
    "",
    reason.trim(),
    "",
  ];
  if (definition?.trim()) {
    lines.push("## Current definition", "", `${from} may have revised the task's definition. This is the card as it is now:`, "", definition.trim(), "");
  }
  lines.push(`Where ${from}'s notes or the current definition differ from the approved plan or diagnosis, follow them. If following them needs a choice the developer hasn't made, report a question instead of guessing.`);
  const testFirst = `Work test-first: for each behaviour change, write a test that fails, then make it pass. Before you finish:\n\n${checks}\n`;
  if (workspace === "main") {
    lines.push(testFirst, "Commit in the main checkout.", "When you're done, report done with what changed and how you checked it.");
    return lines.join("\n");
  }
  lines.push(
    `If \`${target}\` has moved, update this worktree's branch from it first (fetch, then merge or rebase onto it).`,
    testFirst,
    `Commit and push to this worktree's branch, so ${prName} updates. Don't open another PR.`,
    "If the PR has been merged meanwhile, don't push anything: report blocked and say that it merged.",
    "When you're done, report done with what changed and how you checked it.",
  );
  return lines.join("\n");
}
