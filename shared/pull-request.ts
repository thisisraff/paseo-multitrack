import { z } from "zod";
import { DONE } from "./tracks.ts";

// The task's PR: the GitHub pull request whose head is the task worktree's branch (CONTEXT.md).
// The board looks it up itself (server/github.ts); this is the vocabulary both sides share.

export const prStates = ["draft", "open", "merged", "closed"] as const;
export type PrState = (typeof prStates)[number];

export const pullRequestSchema = z.object({ number: z.number().int(), url: z.string(), state: z.enum(prStates) });
export type PullRequest = z.output<typeof pullRequestSchema>;

/** PR size (CONTEXT.md), the same shape as a snapshot's `diff`, so `diffSummary` words both. */
export const prSizeSchema = z.object({ files: z.number().int(), additions: z.number().int(), deletions: z.number().int() });
export type PrSize = z.output<typeof prSizeSchema>;

/** In the order the task page lists them. */
export const PR_CHECK_STATES = ["failed", "pending", "skipped", "passed"] as const;
export type PrCheckState = (typeof PR_CHECK_STATES)[number];

/** One of the PR checks (CONTEXT.md). Only these three fields are stored, so timestamps can't cause writes. */
export const prCheckSchema = z.object({ name: z.string(), state: z.enum(PR_CHECK_STATES), url: z.string() });
export type PrCheck = z.output<typeof prCheckSchema>;

/**
 * What a lookup learns about the task's PR. `conflicts` is whether GitHub says it can't merge into `base` (its base
 * branch now) cleanly: null while GitHub hasn't worked that out yet, which it does lazily after the base moves.
 */
export type FoundPullRequest = { pr: PullRequest; size: PrSize; checks: PrCheck[]; conflicts: boolean | null; base: string };

/** "PR #42 · draft". An open PR reads "ready": ready for review, as GitHub's button says. */
export function prLabel(pr: PullRequest): string {
  return `PR #${pr.number} · ${pr.state === "open" ? "ready" : pr.state}`;
}

/** The timeline's wording for what changed between two lookups. Null when nothing did. */
export function prTransition(before: PullRequest | null, after: PullRequest): string | null {
  const name = `PR #${after.number}`;
  if (after.state === "merged") return before?.number === after.number && before.state === "merged" ? null : `${name} merged`;
  if (after.state === "closed") return before?.number === after.number && before.state === "closed" ? null : `${name} closed without merging`;
  if (!before || before.number !== after.number) return after.state === "draft" ? `${name} opened (draft)` : `${name} opened`;
  if (before.state === after.state) return null;
  if (before.state === "closed" || before.state === "merged") return `${name} reopened`;
  return after.state === "open" ? `${name} marked ready` : `${name} moved back to draft`;
}

// Tolerant by design: a check that looks odd mustn't fail the lookup, and with it the PR's chip.
export const ghCheck = z.object({
  __typename: z.string().nullish(),
  name: z.string().nullish(),
  workflowName: z.string().nullish(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  detailsUrl: z.string().nullish(),
  context: z.string().nullish(),
  state: z.string().nullish(),
  targetUrl: z.string().nullish(),
  startedAt: z.string().nullish(),
});
export type GhCheck = z.output<typeof ghCheck>;

const ghPullRequests = z.array(
  z.object({
    number: z.number().int(),
    url: z.string(),
    state: z.enum(["OPEN", "MERGED", "CLOSED"]),
    isDraft: z.boolean(),
    additions: z.number().int(),
    deletions: z.number().int(),
    changedFiles: z.number().int(),
    statusCheckRollup: z.array(ghCheck).nullish(),
    mergeable: z.string().nullish(),
    baseRefName: z.string().nullish(),
  }),
);

/**
 * PR `number` in `gh pr list --json number,url,state,isDraft,additions,deletions,changedFiles,statusCheckRollup,mergeable,baseRefName`
 * output,
 * or without a number the newest, or null for none. A branch can have had several (one closed, a new one opened): a task
 * created for a PR keeps that one, any other task follows the newest.
 */
export function pullRequestFromList(ghJson: unknown, number?: number): FoundPullRequest | null {
  const listed = ghPullRequests.parse(ghJson);
  const newest = number === undefined ? listed.sort((a, b) => b.number - a.number)[0] : listed.find((pr) => pr.number === number);
  if (!newest) return null;
  const state: PrState = newest.state === "MERGED" ? "merged" : newest.state === "CLOSED" ? "closed" : newest.isDraft ? "draft" : "open";
  return {
    pr: { number: newest.number, url: newest.url, state },
    size: { files: newest.changedFiles, additions: newest.additions, deletions: newest.deletions },
    checks: toPrChecks(newest.statusCheckRollup ?? [], newest.url),
    conflicts: newest.mergeable === "CONFLICTING" ? true : newest.mergeable === "MERGEABLE" ? false : null,
    base: newest.baseRefName ?? "",
  };
}

const FAILED_CONCLUSIONS = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

function checkState(check: GhCheck): PrCheckState {
  if (check.__typename === "CheckRun") {
    if (check.status !== "COMPLETED") return "pending";
    if (check.conclusion === "SUCCESS") return "passed";
    return FAILED_CONCLUSIONS.has(check.conclusion ?? "") ? "failed" : "skipped";
  }
  if (check.state === "SUCCESS") return "passed";
  return check.state === "FAILURE" || check.state === "ERROR" ? "failed" : "pending";
}

// An unfinished run outranks a completed attempt on any timestamp: a queued re-run has a null or zero-time startedAt.
const unfinished = (check: GhCheck) => check.__typename === "CheckRun" && check.status !== "COMPLETED";

const checkName = (check: GhCheck) => (check.__typename === "CheckRun" ? (check.workflowName ? `${check.workflowName} / ${check.name}` : (check.name ?? "")) : (check.context ?? ""));

/**
 * The name of every run that failed, one per run: unlike `toPrChecks`, a later run of the same name doesn't
 * hide it. GitHub doesn't say which event a run came from, so a merge step can't trust the newest to replace it.
 */
export function failedRuns(rollup: readonly GhCheck[]): string[] {
  return rollup.filter((check) => checkState(check) === "failed").map(checkName);
}

/**
 * Canonical, so gh's ordering and timestamps can't cause writes. The rollup can list a re-run beside its
 * earlier attempts: the newest of each name wins, so an old failure can't keep reading "1 failed".
 */
export function toPrChecks(rollup: readonly GhCheck[], prUrl: string): PrCheck[] {
  const newest = new Map<string, GhCheck>();
  for (const check of rollup) {
    const name = checkName(check);
    const seen = newest.get(name);
    if (!seen || (unfinished(check) === unfinished(seen) ? (check.startedAt ?? "") >= (seen.startedAt ?? "") : unfinished(check))) newest.set(name, check);
  }
  return [...newest]
    .map(([name, check]): PrCheck => ({ name, state: checkState(check), url: (check.__typename === "CheckRun" ? check.detailsUrl : check.targetUrl) || prUrl }))
    .sort((a, b) => PR_CHECK_STATES.indexOf(a.state) - PR_CHECK_STATES.indexOf(b.state) || a.name.localeCompare(b.name));
}

/** How many checks are in each state, in the rows' order, leaving out states with none. */
export function prCheckCounts(checks: readonly PrCheck[]): { state: PrCheckState; count: number }[] {
  return PR_CHECK_STATES.map((state) => ({ state, count: checks.filter((c) => c.state === state).length })).filter(({ count }) => count > 0);
}

/** Whether the board keeps this task's PR checks fresh: the one rule, so polling and the page can't disagree. */
export function prKeptFresh({ pr, stepId, archivedAt, workspaceId }: { pr: PullRequest | null; stepId: string; archivedAt: string | null; workspaceId: string | null }): boolean {
  return (pr?.state === "open" || pr?.state === "draft") && stepId !== DONE.id && !archivedAt && workspaceId !== null;
}
