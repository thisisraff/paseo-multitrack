import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { failedRuns, ghCheck, pullRequestFromList, toPrChecks, type FoundPullRequest, type PrCheck } from "../shared/pull-request.ts";
import { errorMessage } from "../shared/errors.ts";
import type { MergeConfirmation, MergeMethod } from "../shared/rpc.ts";
import type { JudgedCommit } from "./store.ts";

/** The slice of `execFile` the lookup needs; tests pass a fake. */
export type Exec = (file: string, args: readonly string[], opts: { cwd?: string; timeout?: number }) => Promise<{ stdout: string; stderr: string }>;

/**
 * `unavailable`: gh is missing or not signed in, so no task's PR can be found (one notice on the board).
 * `failed`: anything else, for this task only (the task keeps its last known PR).
 */
export type PrLookup =
  | ({ kind: "found" } & FoundPullRequest)
  | { kind: "none" }
  | { kind: "unavailable"; reason: string }
  | { kind: "failed"; error: string };

export const execFileAsync: Exec = promisify(execFile);

/** Each call is short: a slow network delays the chip, it mustn't hold up turn ends for long. */
const TIMEOUT_MS = 10_000;

/** Finds the task's PR: PR `number`, or else the newest, among the pull requests whose head is the branch checked out in `directory`. */
export async function findPullRequest(directory: string, exec: Exec = execFileAsync, number?: number): Promise<PrLookup> {
  const opts = { cwd: directory, timeout: TIMEOUT_MS };
  let branch: string;
  try {
    branch = (await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts)).stdout.trim();
  } catch (err) {
    return { kind: "failed", error: `Couldn't read the worktree's branch: ${describe(err)}` };
  }
  // A detached HEAD prints "HEAD": there's no branch to look up.
  if (!branch || branch === "HEAD") return { kind: "failed", error: "The worktree has no branch checked out." };

  const gh = process.env.GH_CLI ?? "gh";
  let stdout: string;
  try {
    ({ stdout } = await exec(gh, ["pr", "list", "--head", branch, "--state", "all", "--json", "number,url,state,isDraft,additions,deletions,changedFiles,statusCheckRollup,mergeable,baseRefName", "--limit", "20"], opts));
  } catch (err) {
    const e = err as { code?: unknown; stderr?: unknown };
    // git already ran in this directory, so ENOENT here is gh itself.
    if (e.code === "ENOENT") return { kind: "unavailable", reason: `gh wasn't found on the daemon's PATH, so the board can't find tasks' PRs. Install GitHub's CLI, or set GH_CLI to its path.` };
    const stderr = typeof e.stderr === "string" ? e.stderr : "";
    if (e.code === 4 || /gh auth login|not logged in/i.test(stderr)) {
      return { kind: "unavailable", reason: "gh isn't signed in, so the board can't find tasks' PRs. Run gh auth login on the daemon's machine." };
    }
    return { kind: "failed", error: describe(err) };
  }
  try {
    const found = pullRequestFromList(JSON.parse(stdout), number);
    return found ? { kind: "found", ...found } : { kind: "none" };
  } catch (err) {
    return { kind: "failed", error: `gh returned something unexpected: ${describe(err)}` };
  }
}

function describe(err: unknown, timeoutMs = TIMEOUT_MS): string {
  const e = err as { killed?: boolean; stderr?: unknown; message?: unknown };
  if (e.killed) return `timed out after ${timeoutMs / 1000} s`;
  const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
  if (stderr) return stderr;
  return errorMessage(err);
}

/**
 * PR `number`'s state and head commit, asked in `directory` (the project checkout: a Done task's
 * worktree may be gone). Null when GitHub has no such PR; throws when gh can't tell.
 */
export async function pullRequestByNumber(directory: string, number: number, exec: Exec = execFileAsync): Promise<{ state: "open" | "closed" | "merged"; headSha: string; baseBranch: string } | null> {
  let stdout: string;
  try {
    ({ stdout } = await exec(process.env.GH_CLI ?? "gh", ["pr", "view", String(number), "--json", "state,headRefOid,baseRefName"], { cwd: directory, timeout: TIMEOUT_MS }));
  } catch (err) {
    if (/could not resolve to a pullrequest|no pull requests found/i.test(String((err as { stderr?: unknown }).stderr ?? ""))) return null;
    throw new Error(describe(err));
  }
  const pr = z.object({ state: z.string(), headRefOid: z.string(), baseRefName: z.string() }).parse(JSON.parse(stdout));
  return { state: /merged/i.test(pr.state) ? "merged" : /closed/i.test(pr.state) ? "closed" : "open", headSha: pr.headRefOid, baseBranch: pr.baseRefName };
}

/** An open PR a new task can adopt (CONTEXT.md, adopted PR): the task works on its head branch. */
export type AdoptablePr = { number: number; url: string; branch: string; base: string; author: string };

/** PR `number`, asked in the project checkout `directory`, when a task may adopt it. Throws the reason it can't. */
export async function pullRequestToAdopt(directory: string, number: number, exec: Exec = execFileAsync): Promise<AdoptablePr> {
  let stdout: string;
  try {
    stdout = await runGh(exec, ["pr", "view", String(number), "--json", "number,url,state,isDraft,headRefName,baseRefName,isCrossRepository,author"], { cwd: directory, timeout: TIMEOUT_MS });
  } catch (err) {
    if (/could not resolve to a pullrequest|no pull requests found/i.test(errorMessage(err))) throw new Error(`No PR #${number} in this project's repository`);
    throw err;
  }
  const pr = z.object({ number: z.number().int(), url: z.string(), state: z.string(), isDraft: z.boolean(), headRefName: z.string(), baseRefName: z.string(), isCrossRepository: z.boolean(), author: z.object({ login: z.string() }) }).parse(JSON.parse(stdout));
  if (/merged/i.test(pr.state)) throw new Error(`PR #${number} has already merged`);
  if (/closed/i.test(pr.state)) throw new Error(`PR #${number} is closed`);
  if (pr.isDraft) throw new Error(`PR #${number} is a draft`);
  // A fork's branch isn't on origin: the task's worktree couldn't check it out, nor push to it.
  if (pr.isCrossRepository) throw new Error(`PR #${number} comes from a fork`);
  return { number: pr.number, url: pr.url, branch: pr.headRefName, base: pr.baseRefName, author: pr.author.login };
}

const STACKED_LIMIT = 100;

/** The open PRs whose base is `branch` (stacked on it), asked in `directory`. Throws a readable error. */
export async function pullRequestsOnBase(directory: string, branch: string, exec: Exec = execFileAsync): Promise<number[]> {
  const stdout = await runGh(exec, ["pr", "list", "--base", branch, "--state", "open", "--json", "number", "--limit", String(STACKED_LIMIT)], { cwd: directory, timeout: TIMEOUT_MS });
  let numbers: number[];
  try {
    numbers = z.array(z.object({ number: z.number() })).parse(JSON.parse(stdout)).map((pr) => pr.number);
  } catch (err) {
    throw new Error(`gh returned something unexpected: ${describe(err)}`);
  }
  // A full page may hide more stacked PRs, which the delete would close: keep the branch instead.
  if (numbers.length >= STACKED_LIMIT) throw new Error(`${STACKED_LIMIT} or more open PRs are based on ${branch}, too many to move`);
  return numbers;
}

/** Moves PR `number` onto `base`, as GitHub's own branch auto-delete does before it deletes a merged branch. */
export async function retargetPullRequest(directory: string, number: number, base: string, exec: Exec = execFileAsync): Promise<void> {
  await runGh(exec, ["pr", "edit", String(number), "--base", base], { cwd: directory, timeout: TIMEOUT_MS });
}

// --- Merge PR (decision 44) ---

/**
 * Merging waits on GitHub's own checks of the merge, which can take a while. A merge cut off by
 * the timeout may still have gone through: the error says to check.
 */
const MERGE_TIMEOUT_MS = 60_000;

const PR_FIELDS = "number,title,url,state,isDraft,mergeable,mergeStateStatus,headRefName,baseRefName,headRefOid,statusCheckRollup,author";
const REPO_FIELDS = "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed";

const ghMergeView = z.object({
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["OPEN", "MERGED", "CLOSED"]),
  isDraft: z.boolean(),
  mergeable: z.string(),
  mergeStateStatus: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRefOid: z.string(),
  statusCheckRollup: z.array(ghCheck).nullish(),
  // Only a merge step reads it, so an odd one mustn't fail Merge PR.
  author: z.object({ login: z.string() }).nullish(),
});
const ghRepoMerge = z.object({ mergeCommitAllowed: z.boolean(), squashMergeAllowed: z.boolean(), rebaseMergeAllowed: z.boolean() });

/** PR `number` as a merge sees it: the PR, its checks and the repository's merge method, read in `directory`. Throws a readable error. */
export type MergeView = { pr: z.output<typeof ghMergeView>; checks: PrCheck[]; method: MergeMethod | null };

export async function readMergeView(directory: string, number: number, exec: Exec = execFileAsync): Promise<MergeView> {
  const opts = { cwd: directory, timeout: TIMEOUT_MS };
  const view = await runGh(exec, ["pr", "view", String(number), "--json", PR_FIELDS], opts);
  const repo = await runGh(exec, ["repo", "view", "--json", REPO_FIELDS], opts);
  try {
    const pr = ghMergeView.parse(JSON.parse(view));
    return { pr, checks: toPrChecks(pr.statusCheckRollup ?? [], pr.url), method: mergeMethod(ghRepoMerge.parse(JSON.parse(repo))) };
  } catch (err) {
    throw new Error(`gh returned something unexpected: ${describe(err)}`);
  }
}

/** What Merge PR's "Are you sure?" shows: PR `number` and its repository, read in `directory`. Throws a readable error. */
export async function prepareMerge(directory: string, number: number, exec: Exec = execFileAsync): Promise<Omit<MergeConfirmation, "deletesBranch" | "mergeStep">> {
  return mergeConfirmation(await readMergeView(directory, number, exec));
}

export function mergeConfirmation({ pr, method }: MergeView): Omit<MergeConfirmation, "deletesBranch" | "mergeStep"> {
  return {
    prNumber: pr.number,
    title: pr.title,
    url: pr.url,
    headBranch: pr.headRefName,
    baseBranch: pr.baseRefName,
    headSha: pr.headRefOid,
    method,
    checks: checksLabel(pr.mergeStateStatus, pr.baseRefName),
    warnings: mergeWarnings(pr),
    blockedReason: blockedReason(pr, method),
    conflicts: pr.state === "OPEN" && pr.mergeable === "CONFLICTING",
  };
}

/**
 * Merges PR `number` only if its head is still `headSha`, the commit you confirmed: GitHub refuses
 * otherwise. The branch is kept (the worktree, and Request changes from Deploy, still need it), and
 * nothing overrides GitHub's own rules (no --admin) or waits for them (no --auto).
 */
export async function mergePullRequest(directory: string, number: number, method: MergeMethod, headSha: string, exec: Exec = execFileAsync): Promise<void> {
  try {
    await runGh(exec, ["pr", "merge", String(number), `--${method}`, "--match-head-commit", headSha], { cwd: directory, timeout: MERGE_TIMEOUT_MS });
  } catch (err) {
    const message = errorMessage(err);
    if (message.startsWith("timed out")) throw new Error(`gh pr merge ${message}: the PR may have merged anyway. Refresh the PR to check.`);
    throw err;
  }
}

/**
 * Why a merge step won't merge the PR on its own (FEAT-430), or null when it may: the PR and base its task was created for, open and not a draft, mergeable,
 * a merge method allowed, at least one check passed, every other one passed or skipped and no run of any failed, its author on the
 * track's list if it has one, and its head and the
 * worktree's HEAD both the judged commit.
 * Stricter than Merge PR's `blockedReason` on purpose: with no branch protection, these checks are the only guard.
 */
export function autoMergeRefusal({ pr, checks, method }: MergeView, facts: MergeFacts): string | null {
  const name = `PR #${pr.number}`;
  if (!facts.createdForPr) return "the task wasn't created for a PR, so no PR is its to merge";
  if (pr.number !== facts.prNumber) return `${name} isn't PR #${facts.prNumber}, the PR its task was created for`;
  if (!facts.base) return "the task has no base recorded, so nothing says where its PR may merge";
  if (pr.baseRefName !== facts.base) return `${name} is based on ${pr.baseRefName} now, not ${facts.base}, the base its task was created for`;
  if (pr.state !== "OPEN") return `${name} isn't open any more: ${pr.state === "MERGED" ? "it has merged" : "it was closed"}`;
  if (pr.isDraft) return `${name} is a draft`;
  if (pr.mergeable === "CONFLICTING") return `${name} conflicts with ${pr.baseRefName}`;
  if (pr.mergeable !== "MERGEABLE") return `GitHub hasn't worked out yet whether ${name} merges cleanly`;
  if (!method) return "The repository allows no merge method";
  if (!checks.length) return `${name} has no checks, so nothing shows it works`;
  const named = (state: PrCheck["state"]) => checks.filter((c) => c.state === state).map((c) => c.name).join(", ");
  if (named("failed")) return `Checks failed: ${named("failed")}`;
  if (named("pending")) return `Checks still running: ${named("pending")}`;
  if (!named("passed")) return `${name} has no passed check, so nothing shows it works`;
  const failedEarlier = [...new Set(failedRuns(pr.statusCheckRollup ?? []))];
  if (failedEarlier.length) return `A run of ${failedEarlier.join(", ")} failed on this commit (even if a later run passed): merge it from Review`;
  if (facts.authors && !authorListed(facts.authors, pr.author?.login)) return `${name} is by ${pr.author?.login ?? "someone gh didn't name"}, and ${facts.trackName} merges only PRs by ${facts.authors.join(", ")}`;
  if ("refused" in facts.judged) return facts.judged.refused;
  const judged = facts.judged.sha;
  if (pr.headRefOid !== judged) return `${name}'s head moved since it was judged (judged ${judged.slice(0, 7)}, now ${pr.headRefOid.slice(0, 7)})`;
  if (facts.worktreeHead === null) return "couldn't read the worktree's commit";
  if (facts.worktreeHead !== judged) return `The worktree moved since it was judged (judged ${judged.slice(0, 7)}, now at ${facts.worktreeHead.slice(0, 7)})`;
  return null;
}

/** What the tracker knows about the task, which a merge step's PR must agree with. */
export type MergeFacts = {
  /** The task was created for a PR (adopted it): only then is there a PR that's its own to merge. */
  createdForPr: boolean;
  /** The PR and the base the task was created for. */
  prNumber: number;
  base: string | null;
  /** The track's author list (`mergeAuthors`), null for anyone's, and its name for the refusal. */
  authors: readonly string[] | null;
  trackName: string;
  /** The worktree's HEAD now, and the judged commit (CONTEXT.md): both must be the PR's head. */
  worktreeHead: string | null;
  judged: JudgedCommit;
};

/** Whether `login` is on a track's author list: GitHub logins are case-insensitive. */
export function authorListed(authors: readonly string[], login: string | undefined): boolean {
  return login !== undefined && authors.some((a) => a.toLowerCase() === login.toLowerCase());
}

/** A merge commit keeps the branch's commits as they were reviewed; squash and rebase are the fallbacks. */
function mergeMethod(repo: z.output<typeof ghRepoMerge>): MergeMethod | null {
  if (repo.mergeCommitAllowed) return "merge";
  if (repo.squashMergeAllowed) return "squash";
  if (repo.rebaseMergeAllowed) return "rebase";
  return null;
}

/** Only what GitHub would certainly refuse blocks; the rest is GitHub's call (see `mergeWarnings`). */
function blockedReason(pr: z.output<typeof ghMergeView>, method: MergeMethod | null): string | null {
  if (pr.state !== "OPEN") return `PR #${pr.number} isn't open any more: ${pr.state === "MERGED" ? "it has merged" : "it was closed"}`;
  if (pr.isDraft) return "Draft PR: mark it ready on GitHub first";
  if (pr.mergeable === "CONFLICTING") return `Conflicts with ${pr.baseRefName}: rebase first`;
  if (!method) return "The repository allows no merge method";
  return null;
}

function mergeWarnings(pr: z.output<typeof ghMergeView>): string[] {
  const warnings: string[] = [];
  if (pr.mergeStateStatus === "BLOCKED") warnings.push("Checks failing or required reviews missing: GitHub may refuse");
  if (pr.mergeStateStatus === "UNSTABLE") warnings.push("Some checks are failing: GitHub may refuse");
  if (pr.mergeStateStatus === "BEHIND") warnings.push(`Behind ${pr.baseRefName}: GitHub may refuse until the branch is updated`);
  if (pr.mergeable === "UNKNOWN") warnings.push("GitHub hasn't worked out yet whether this merges cleanly: it checks when you merge");
  return warnings;
}

/** GitHub's `mergeStateStatus` in plain words. */
function checksLabel(status: string, base: string): string {
  switch (status) {
    case "CLEAN":
    case "HAS_HOOKS":
      return "Ready to merge";
    case "BLOCKED":
      return "Blocked by checks or reviews";
    case "UNSTABLE":
      return "Some checks failing";
    case "BEHIND":
      return `Behind ${base}`;
    case "DIRTY":
      return "Conflicts";
    case "DRAFT":
      return "Draft";
    default:
      return "Not known yet";
  }
}

/** Runs gh and returns its output; a failure throws gh's own words, or what to do about a missing or signed-out gh. */
export async function runGh(exec: Exec, args: readonly string[], opts: { cwd: string; timeout: number }): Promise<string> {
  const gh = process.env.GH_CLI ?? "gh";
  try {
    return (await exec(gh, args, opts)).stdout;
  } catch (err) {
    const e = err as { code?: unknown; stderr?: unknown };
    if (e.code === "ENOENT") throw new Error("gh wasn't found on the daemon's PATH, so the board can't work with PRs. Install GitHub's CLI, or set GH_CLI to its path.");
    const stderr = typeof e.stderr === "string" ? e.stderr : "";
    if (e.code === 4 || /gh auth login|not logged in/i.test(stderr)) throw new Error("gh isn't signed in, so the board can't work with PRs. Run gh auth login on the daemon's machine.");
    throw new Error(describe(err, opts.timeout));
  }
}
