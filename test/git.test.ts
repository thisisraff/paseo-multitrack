import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchExists, deleteBranch, ghPullRequest, readWorktree, withPrDiff } from "../server/git.ts";
import type { WorktreeState } from "../server/workflow.ts";

/** A clone of a bare "origin", with main pushed and a task branch checked out. */
function repo() {
  const root = mkdtempSync(join(tmpdir(), "wt-git-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, stdio: "pipe" }).toString().trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { stdio: "pipe" });
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "Test");
  git("checkout", "-q", "-b", "main");
  writeFileSync(join(work, "a.txt"), "one\ntwo\n");
  git("add", ".");
  git("commit", "-qm", "init");
  git("push", "-q", "origin", "main");
  git("checkout", "-q", "-b", "task/playlist-import");
  return { root, work, git };
}

test("a task branch: names its branch and head, counts unpushed commits and the diff against the base", async () => {
  const { work, git } = repo();
  writeFileSync(join(work, "a.txt"), "one\nTWO\nthree\n");
  writeFileSync(join(work, "b.txt"), "new\n");
  git("add", ".");
  git("commit", "-qm", "work");
  git("commit", "-q", "--allow-empty", "-m", "more");

  const state = await readWorktree(work, "main");
  assert.equal(state.readable, true);
  assert.equal(state.branch, "task/playlist-import");
  assert.equal(state.head, git("rev-parse", "HEAD"));
  assert.equal(state.unpushed, 2, "a branch that was never pushed counts every commit");
  assert.equal(state.uncommitted, 0);
  assert.deepEqual(state.diff, { files: 2, additions: 3, deletions: 1 });
  assert.deepEqual(state.notes, []);

  git("push", "-q", "origin", "task/playlist-import");
  assert.equal((await readWorktree(work, "main")).unpushed, 0);
});

test("once the merged PR's branch is gone from origin, commits up to its head count as pushed, and later ones don't", async () => {
  const { work, git } = repo();
  git("commit", "-q", "--allow-empty", "-m", "work");
  git("commit", "-q", "--allow-empty", "-m", "more");
  git("push", "-q", "origin", "task/playlist-import");
  const prHead = git("rev-parse", "HEAD");
  // What deleting the branch on GitHub does to the worktree: no remote ref holds the commits any more.
  git("push", "-q", "origin", "--delete", "task/playlist-import");
  assert.equal((await readWorktree(work, "main")).unpushed, 2);
  assert.equal((await readWorktree(work, "main", prHead)).unpushed, 0);

  git("commit", "-q", "--allow-empty", "-m", "after the merge");
  assert.equal((await readWorktree(work, "main", prHead)).unpushed, 1);
  assert.equal((await readWorktree(work, "main", "0123456789abcdef0123456789abcdef01234567")).unpushed, 3, "a head that isn't a local commit: the plain count");
});

test("a repo with no remote has nothing to push", async () => {
  const { work, git } = repo();
  git("commit", "-q", "--allow-empty", "-m", "local only");
  git("remote", "remove", "origin");
  const state = await readWorktree(work, "main");
  assert.equal(state.unpushed, 0);
  assert.deepEqual(state.notes, []);
});

test("uncommitted files are counted, the .pr-review/ ledger aside", async () => {
  const { work } = repo();
  writeFileSync(join(work, "a.txt"), "changed\n");
  writeFileSync(join(work, "untracked.txt"), "x\n");
  mkdirSync(join(work, ".pr-review"));
  writeFileSync(join(work, ".pr-review", "ledger.json"), "{}\n");
  assert.equal((await readWorktree(work, "main")).uncommitted, 2);
});

test("a QA recording left in .qa/ isn't uncommitted work, even if it wasn't excluded from git", async () => {
  const { work } = repo();
  mkdirSync(join(work, ".qa", "videos"), { recursive: true });
  writeFileSync(join(work, ".qa", "videos", "a.webm"), "video\n");
  writeFileSync(join(work, ".qa", "record.mjs"), "// driver\n");
  assert.equal((await readWorktree(work, "main")).uncommitted, 0);
});

test("without a base branch there's no diff stat, and a note says why", async () => {
  const { work } = repo();
  const state = await readWorktree(work, null);
  assert.equal(state.diff, null);
  assert.deepEqual(state.notes, ["Diff stat: no base branch"]);
});

test("a directory that's gone is unreadable", async () => {
  const { root } = repo();
  const state = await readWorktree(join(root, "gone"), "main");
  assert.equal(state.readable, false);
  assert.equal(state.branch, null);
  assert.equal(state.uncommitted, null);
  assert.equal(state.unpushed, null);
  assert.equal(state.notes.length, 1);
});

test("a directory git can't read but that's still there is readable, with nothing known about its work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-notgit-"));
  writeFileSync(join(dir, "work.txt"), "uncommitted\n");
  const state = await readWorktree(dir, "main");
  assert.equal(state.readable, true, "it may still hold work, so it isn't gone");
  assert.equal(state.uncommitted, null);
  assert.equal(state.unpushed, null);
  assert.match(state.notes[0]!, /^Worktree: git couldn't read it/);
});

test("the PR lookup runs the gh set in GH_CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wt-gh-"));
  const gh = join(dir, "my-gh");
  writeFileSync(gh, `#!/bin/sh\necho '{"url":"https://github.com/o/r/pull/7","number":7,"state":"OPEN"}'\n`);
  chmodSync(gh, 0o755);
  const before = process.env.GH_CLI;
  process.env.GH_CLI = gh;
  try {
    assert.deepEqual(await ghPullRequest(dir, "task/x"), { url: "https://github.com/o/r/pull/7", number: 7, state: "open" });
    writeFileSync(gh, `#!/bin/sh\necho 'no pull requests found for branch "task/x"' >&2\nexit 1\n`);
    assert.equal(await ghPullRequest(dir, "task/x"), null, "a branch without a PR");
  } finally {
    if (before === undefined) delete process.env.GH_CLI;
    else process.env.GH_CLI = before;
  }
});

test("a branch exists if it's local or on origin", async () => {
  const { work, git } = repo();
  git("push", "-q", "origin", "task/playlist-import");
  git("checkout", "-q", "main");
  git("branch", "-q", "-D", "task/playlist-import");
  assert.equal(await branchExists(work, "task/playlist-import"), true, "only on origin");
  assert.equal(await branchExists(work, "main"), true);
  assert.equal(await branchExists(work, "task/never-was"), false);
});

const read: WorktreeState = {
  readable: true,
  branch: "task/x",
  head: "abc",
  uncommitted: 0,
  unpushed: 0,
  diff: { files: 0, additions: 0, deletions: 0 },
  pr: { url: "https://github.com/o/r/pull/7", number: 7, state: "merged" },
  notes: [],
};
const prDiff = { files: 3, additions: 40, deletions: 2 };
const fails = async (): Promise<never> => {
  throw new Error("gh: offline");
};

test("with a PR, the diff stat is the PR's own: a merged PR's base already has the work", async () => {
  const asked: string[] = [];
  const state = await withPrDiff({ ...read, notes: ["Diff stat: couldn't read"] }, async (url) => (asked.push(url), prDiff));
  assert.deepEqual(asked, ["https://github.com/o/r/pull/7"]);
  assert.deepEqual(state.diff, prDiff);
  assert.deepEqual(state.notes, []);
});

test("when the PR's diff stat can't be read, git's stays, unless the PR is merged", async () => {
  const open = await withPrDiff({ ...read, pr: { url: "https://github.com/o/r/pull/7", number: 7, state: "open" } }, fails);
  assert.deepEqual(open.diff, read.diff);
  const merged = await withPrDiff(read, fails);
  assert.equal(merged.diff, null);
  assert.deepEqual(merged.notes, ["Diff stat: couldn't read the merged PR's"]);
});

test("without a PR, or when it couldn't be checked, git's diff stat stands", async () => {
  for (const pr of [null, "unknown"] as const) {
    const state = await withPrDiff({ ...read, pr }, fails);
    assert.deepEqual(state.diff, read.diff);
  }
});

// --- Delete the branch (decision 57) ---

/** The repo with the task branch pushed, and `main` checked out again, as the project checkout is once the worktree is gone. */
function pushedTask() {
  const ctx = repo();
  ctx.git("commit", "-q", "--allow-empty", "-m", "work");
  ctx.git("push", "-q", "origin", "task/playlist-import");
  const head = ctx.git("rev-parse", "HEAD");
  ctx.git("checkout", "-q", "main");
  const remoteHead = () => execFileSync("git", ["ls-remote", "--heads", "origin", "task/playlist-import"], { cwd: ctx.work }).toString().trim();
  return { ...ctx, head, remoteHead };
}

test("deleting the branch at the expected head removes it locally and on origin", async () => {
  const { work, git, head, remoteHead } = pushedTask();
  assert.deepEqual(await deleteBranch(work, "task/playlist-import", "local", head), { result: "deleted" });
  assert.equal(git("branch", "--list", "task/playlist-import"), "");
  assert.deepEqual(await deleteBranch(work, "task/playlist-import", "remote", head), { result: "deleted" });
  assert.equal(remoteHead(), "");
});

test("a branch that moved since the merge is kept: the local check and the remote lease", async () => {
  const { work, git, head, root, remoteHead } = pushedTask();
  git("checkout", "-q", "task/playlist-import");
  git("commit", "-q", "--allow-empty", "-m", "after the merge");
  git("checkout", "-q", "main");
  const local = await deleteBranch(work, "task/playlist-import", "local", head);
  assert.equal(local.result, "skipped");
  assert.match(local.reason!, /moved/);
  assert.notEqual(git("branch", "--list", "task/playlist-import"), "");

  // Someone pushed to the remote branch after the merge.
  const other = join(root, "other");
  execFileSync("git", ["clone", "-q", "-b", "task/playlist-import", join(root, "origin.git"), other], { stdio: "pipe" });
  execFileSync("git", ["-c", "user.email=o@example.com", "-c", "user.name=O", "commit", "-q", "--allow-empty", "-m", "pushed later"], { cwd: other });
  execFileSync("git", ["push", "-q", "origin", "task/playlist-import"], { cwd: other, stdio: "pipe" });
  let hooked = false;
  const remote = await deleteBranch(work, "task/playlist-import", "remote", head, async () => ((hooked = true), null));
  assert.equal(remote.result, "skipped");
  assert.match(remote.reason!, /moved/);
  assert.notEqual(remoteHead(), "");
  assert.ok(!hooked, "the stacked PRs were moved off a branch that's kept");
});

test("a reason from the hook before the remote delete keeps the branch", async () => {
  const { work, head, remoteHead } = pushedTask();
  assert.deepEqual(await deleteBranch(work, "task/playlist-import", "remote", head, async () => "PR #9 is still based on it"), { result: "skipped", reason: "PR #9 is still based on it" });
  assert.notEqual(remoteHead(), "");
});

test("a branch checked out in a worktree isn't deleted locally", async () => {
  const { work, git, head, root } = pushedTask();
  git("worktree", "add", "-q", join(root, "wt"), "task/playlist-import");
  const local = await deleteBranch(work, "task/playlist-import", "local", head);
  assert.equal(local.result, "skipped");
  assert.match(local.reason!, /checked out/);
  assert.notEqual(git("branch", "--list", "task/playlist-import"), "");
});

test("a branch that's already gone counts as gone, locally and on origin", async () => {
  const { work, git, head } = pushedTask();
  git("branch", "-D", "task/playlist-import");
  git("push", "-q", "origin", "--delete", "task/playlist-import");
  assert.deepEqual(await deleteBranch(work, "task/playlist-import", "local", head), { result: "gone" });
  assert.deepEqual(await deleteBranch(work, "task/playlist-import", "remote", head), { result: "gone" });
});

test("the remote delete doesn't run the checkout's pre-push hook: a slow one would use up its network limit", async () => {
  const { work, head, remoteHead } = pushedTask();
  writeFileSync(join(work, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(work, ".git", "hooks", "pre-push"), 0o755);
  assert.deepEqual(await deleteBranch(work, "task/playlist-import", "remote", head), { result: "deleted" });
  assert.equal(remoteHead(), "");
});

/** Runs `fn` with a `git` first on PATH that stalls on `stalled`, with a child of its own as ssh would be, and is real git otherwise. */
async function withStalledGit<T>(stalled: "ls-remote" | "push", fn: () => Promise<T>): Promise<T> {
  const real = execFileSync("which", ["git"]).toString().trim();
  const bin = mkdtempSync(join(tmpdir(), "wt-stalled-git-"));
  writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$1" = "${stalled}" ]; then sleep 30 & wait; else exec "${real}" "$@"; fi\n`);
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = path;
  }
}

for (const stalled of ["ls-remote", "push"] as const) {
  test(`a stalled git ${stalled} fails the remote delete instead of holding it forever`, { timeout: 5_000 }, async () => {
    const { work, git } = repo();
    git("push", "-q", "origin", "task/playlist-import");
    const head = git("rev-parse", "HEAD");
    await withStalledGit(stalled, () => assert.rejects(deleteBranch(work, "task/playlist-import", "remote", head, undefined, 200), { killed: true }));
    assert.ok(git("ls-remote", "--heads", "origin", "task/playlist-import"), "the branch is still there");
  });
}
