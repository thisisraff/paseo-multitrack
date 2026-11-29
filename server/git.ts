import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { errorMessage } from "../shared/errors.ts";
import type { PrState } from "../shared/snapshot.ts";
import type { WorktreeState } from "./workflow.ts";
import { runGh } from "./github.ts";

const execFileAsync = promisify(execFile);

/** As long as `gh` gets for a lookup. */
const NETWORK_TIMEOUT_MS = 10_000;
/** Far beyond what a local git command takes: only a stalled one (a lock, a hung hook) hits it, and it mustn't hold up the task's chain. */
const LOCAL_TIMEOUT_MS = 60_000;

async function git(directory: string, args: string[], timeout = LOCAL_TIMEOUT_MS): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: directory, timeout });
  return stdout.trim();
}

/** The branch checked out in `directory`. Null for a detached HEAD; throws when git fails. */
export async function currentBranch(directory: string): Promise<string | null> {
  const branch = await git(directory, ["rev-parse", "--abbrev-ref", "HEAD"]);
  // A detached HEAD prints "HEAD": there's no branch to name.
  return branch && branch !== "HEAD" ? branch : null;
}

/**
 * Scratch folders agents keep in the worktree, excluded from git: the review ledger and the QA
 * recordings. They never count as uncommitted, even where the exclude step was skipped.
 */
const SCRATCH_DIRS = [".pr-review/", ".qa/"];

/**
 * What git says about a worktree, best-effort: each read that fails is null, with a note.
 * A directory that's gone (e.g. a removed worktree) is `readable: false`. One that's there but git
 * can't read (a moved main repo, "dubious ownership", no git on the PATH) may still hold work, so
 * it's readable with its work unknown.
 * `pushedHead`: a merged PR's head, whose commits count as pushed even once its branch is gone
 * from origin. One that isn't a local commit is ignored, so the count errs on the side of holding.
 */
export async function readWorktree(directory: string, base: string | null, pushedHead?: string): Promise<Omit<WorktreeState, "pr">> {
  let branch: string | null;
  try {
    branch = await currentBranch(directory);
  } catch (err) {
    if (existsSync(directory)) {
      const reason = String((err as { stderr?: unknown }).stderr ?? "").trim().split("\n")[0] || errorMessage(err);
      return { readable: true, branch: null, head: null, uncommitted: null, unpushed: null, diff: null, notes: [`Worktree: git couldn't read it (${reason})`] };
    }
    return { readable: false, branch: null, head: null, uncommitted: null, unpushed: null, diff: null, notes: ["Worktree: gone"] };
  }
  const notes: string[] = [];
  const read = async <T>(label: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch {
      notes.push(`${label}: couldn't read`);
      return null;
    }
  };
  const head = await read("Head commit", () => git(directory, ["rev-parse", "HEAD"]));
  const uncommitted = await read("Uncommitted changes", async () => {
    // No trim of the first line: porcelain's status steps can start with a space.
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: directory, timeout: LOCAL_TIMEOUT_MS });
    return stdout.split("\n").filter((line) => line && !SCRATCH_DIRS.some((dir) => line.slice(3).startsWith(dir))).length;
  });
  const unpushed = await read("Unpushed commits", async () => {
    // With no remote there's nowhere to push: cleanup keeps the local branch, so nothing is lost.
    if (!(await git(directory, ["remote"]))) return 0;
    const merged = pushedHead ? await git(directory, ["rev-parse", "--verify", "--quiet", `${pushedHead}^{commit}`]).catch(() => "") : "";
    return Number(await git(directory, ["rev-list", "--count", "HEAD", "--not", "--remotes", ...(merged ? [merged] : [])]));
  });
  let diff: WorktreeState["diff"] = null;
  if (!base) notes.push("Diff stat: no base branch");
  else diff = await read("Diff stat", async () => parseShortstat(await git(directory, ["diff", "--shortstat", `${base}...HEAD`])));
  return { readable: true, branch, head, uncommitted, unpushed, diff, notes };
}

/** " 5 files changed, 120 insertions(+), 30 deletions(-)"; empty when nothing changed. */
function parseShortstat(text: string): NonNullable<WorktreeState["diff"]> {
  const count = (pattern: RegExp) => Number(text.match(pattern)?.[1] ?? 0);
  return { files: count(/(\d+) files? changed/), additions: count(/(\d+) insertions?\(\+\)/), deletions: count(/(\d+) deletions?\(-\)/) };
}

/** GitHub's PR state ("OPEN", "CLOSED", "MERGED", any case) as the snapshot records it. */
export function prState(state: string, isMerged = false): PrState {
  if (isMerged || /merged/i.test(state)) return "merged";
  return /closed/i.test(state) ? "closed" : "open";
}

/** The branch's PR according to `gh`. Null when it has none; throws when `gh` can't tell (not installed, signed out, offline). */
export async function ghPullRequest(directory: string, branch: string): Promise<WorktreeState["pr"]> {
  try {
    const stdout = await runGh(execFileAsync, ["pr", "view", branch, "--json", "url,number,state"], { cwd: directory, timeout: NETWORK_TIMEOUT_MS });
    const pr = JSON.parse(stdout) as { url: string; number: number; state: string };
    return { url: pr.url, number: pr.number, state: prState(pr.state) };
  } catch (err) {
    // runGh's error carries gh's stderr.
    if (/no pull requests found/i.test(errorMessage(err))) return null;
    throw err;
  }
}

type Diff = NonNullable<WorktreeState["diff"]>;

/** The PR's own diff stat according to `gh` (`pr`: its URL or number); throws when `gh` can't tell. */
export async function ghPullRequestDiff(directory: string, pr: string): Promise<Diff> {
  const stdout = await runGh(execFileAsync, ["pr", "view", pr, "--json", "changedFiles,additions,deletions"], { cwd: directory, timeout: NETWORK_TIMEOUT_MS });
  const d = JSON.parse(stdout) as { changedFiles: number; additions: number; deletions: number };
  return { files: d.changedFiles, additions: d.additions, deletions: d.deletions };
}

/**
 * With a PR, the snapshot's diff stat is the PR's own: once it's merged the base contains the work,
 * so `base...HEAD` would read "0 files". When the PR's can't be read, git's stays, except for a
 * merged PR, whose git diff would wrongly say nothing changed.
 */
export async function withPrDiff(state: WorktreeState, readPrDiff: (pr: string) => Promise<Diff>): Promise<WorktreeState> {
  const { pr } = state;
  if (!pr || pr === "unknown") return state;
  const notes = state.notes.filter((note) => !note.startsWith("Diff stat:"));
  try {
    return { ...state, diff: await readPrDiff(pr.url), notes };
  } catch {
    if (pr.state !== "merged") return state;
    return { ...state, diff: null, notes: [...notes, "Diff stat: couldn't read the merged PR's"] };
  }
}

/** Whether `branch` exists locally or as origin's remote-tracking branch. */
export async function branchExists(directory: string, branch: string): Promise<boolean> {
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    try {
      await git(directory, ["show-ref", "--verify", "--quiet", ref]);
      return true;
    } catch {
      // Not this one.
    }
  }
  return false;
}

/** Fetches origin's `branch` into its remote-tracking ref, which a new worktree can then check out (`branchExists` counts it). */
export async function fetchBranch(directory: string, branch: string): Promise<void> {
  await git(directory, ["fetch", "--quiet", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`], NETWORK_TIMEOUT_MS);
}

/** What deleting one side of a branch did. `skipped`: it's kept, and `reason` says why. */
export type BranchDeletion = { result: "deleted" | "gone" } | { result: "skipped"; reason: string };

/**
 * Deletes the merged task branch on one side, only while it's still at `expectedHead` (the merged
 * PR's head), so work added after the merge is never lost. Locally, a branch some worktree has
 * checked out is kept too: `update-ref -d` would delete it from under that worktree, so this checks
 * first and uses `branch -D`. On origin a lease does the check, so a push racing the delete fails
 * it. `beforeRemoteDelete` runs once origin's head has checked out, just before the push: a reason it
 * returns keeps the branch. Throws when git fails some other way, or a call to origin stalls past
 * `networkTimeoutMs`: Merge PR waits for this before it finishes the step.
 */
export async function deleteBranch(
  directory: string,
  branch: string,
  side: "local" | "remote",
  expectedHead: string,
  beforeRemoteDelete?: () => Promise<string | null>,
  networkTimeoutMs = NETWORK_TIMEOUT_MS,
): Promise<BranchDeletion> {
  const ref = `refs/heads/${branch}`;
  if (side === "local") {
    const head = await git(directory, ["rev-parse", "--verify", "--quiet", ref]).catch(() => "");
    if (!head) return { result: "gone" };
    const worktrees = await git(directory, ["worktree", "list", "--porcelain"]);
    if (worktrees.split("\n").includes(`branch ${ref}`)) return { result: "skipped", reason: "it's checked out in a worktree" };
    if (head !== expectedHead) return { result: "skipped", reason: "it has moved since the PR merged" };
    await git(directory, ["branch", "-D", branch]);
    return { result: "deleted" };
  }
  const listed = await git(directory, ["ls-remote", "--heads", "origin", ref], networkTimeoutMs);
  const remoteHead = listed.split(/\s+/)[0] ?? "";
  if (!remoteHead) return { result: "gone" };
  if (remoteHead !== expectedHead) return { result: "skipped", reason: "it has moved since the PR merged" };
  const held = await beforeRemoteDelete?.();
  if (held) return { result: "skipped", reason: held };
  try {
    await git(directory, ["push", "--quiet", "--no-verify", `--force-with-lease=${ref}:${expectedHead}`, "origin", `:${ref}`], networkTimeoutMs);
  } catch (err) {
    // Lost the race to a push: the lease kept the branch.
    if (/stale info|rejected/i.test(String((err as { stderr?: unknown }).stderr ?? ""))) return { result: "skipped", reason: "it has moved since the PR merged" };
    throw err;
  }
  return { result: "deleted" };
}
