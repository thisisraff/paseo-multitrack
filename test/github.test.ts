import { test } from "node:test";
import assert from "node:assert/strict";
import { autoMergeRefusal, findPullRequest, mergePullRequest, prepareMerge, readMergeView, pullRequestByNumber, pullRequestToAdopt, pullRequestsOnBase, retargetPullRequest, type Exec, type MergeView } from "../server/github.ts";
import { fakeGh } from "./fakes.ts";

/** A fake `execFile`: git answers with `branch`, gh with `gh` (a stdout string or an error to throw). */
function fakeExec(branch: string | Error, gh: string | Error) {
  const calls: { file: string; args: readonly string[]; cwd: string | undefined; timeout: number | undefined }[] = [];
  const exec: Exec = async (file, args, opts) => {
    calls.push({ file, args, cwd: opts.cwd, timeout: opts.timeout });
    const answer = file === "git" ? branch : gh;
    if (answer instanceof Error) throw answer;
    return { stdout: answer, stderr: "" };
  };
  return { exec, calls };
}

function execError(props: { code?: string | number; stderr?: string; killed?: boolean; message?: string }): Error {
  return Object.assign(new Error(props.message ?? "Command failed"), props);
}

const list = JSON.stringify([{ number: 42, url: "https://github.com/o/r/pull/42", state: "OPEN", isDraft: true, additions: 446, deletions: 69, changedFiles: 17, mergeable: "MERGEABLE", baseRefName: "main" }]);

test("finds the newest PR for the worktree's branch, asking gh in the worktree with a timeout", async () => {
  const { exec, calls } = fakeExec("task/playlist-import-ab12\n", list);
  const result = await findPullRequest("/worktrees/task", exec);
  assert.deepEqual(result, { kind: "found", pr: { number: 42, url: "https://github.com/o/r/pull/42", state: "draft" }, size: { files: 17, additions: 446, deletions: 69 }, checks: [], conflicts: false, base: "main" });
  assert.deepEqual(calls[1]!.args, ["pr", "list", "--head", "task/playlist-import-ab12", "--state", "all", "--json", "number,url,state,isDraft,additions,deletions,changedFiles,statusCheckRollup,mergeable,baseRefName", "--limit", "20"]);
  for (const call of calls) {
    assert.equal(call.cwd, "/worktrees/task");
    assert.equal(call.timeout, 10_000);
  }
});

test("an empty list is no PR yet", async () => {
  const { exec } = fakeExec("task/x", "[]");
  assert.deepEqual(await findPullRequest("/w", exec), { kind: "none" });
});

test("gh missing or not signed in is unavailable", async () => {
  const missing = await findPullRequest("/w", fakeExec("task/x", execError({ code: "ENOENT" })).exec);
  assert.equal(missing.kind, "unavailable");
  assert.match(missing.kind === "unavailable" ? missing.reason : "", /gh wasn't found on the daemon's PATH/);

  const exit4 = await findPullRequest("/w", fakeExec("task/x", execError({ code: 4 })).exec);
  assert.equal(exit4.kind, "unavailable");
  assert.match(exit4.kind === "unavailable" ? exit4.reason : "", /gh auth login/);

  const stderr = await findPullRequest("/w", fakeExec("task/x", execError({ code: 1, stderr: "To get started with GitHub CLI, please run:  gh auth login" })).exec);
  assert.equal(stderr.kind, "unavailable");
});

test("other failures are failed: timeout, no remote, a missing worktree, a detached HEAD", async () => {
  const timeout = await findPullRequest("/w", fakeExec("task/x", execError({ killed: true, code: null as unknown as number })).exec);
  assert.equal(timeout.kind, "failed");
  assert.match(timeout.kind === "failed" ? timeout.error : "", /timed out/);

  const noRemote = await findPullRequest("/w", fakeExec("task/x", execError({ code: 1, stderr: "no git remotes found" })).exec);
  assert.deepEqual(noRemote, { kind: "failed", error: "no git remotes found" });

  // git runs first, in the same directory: its ENOENT is the worktree that's gone, not a missing gh.
  const gone = await findPullRequest("/w", fakeExec(execError({ code: "ENOENT", message: "spawn git ENOENT" }), list).exec);
  assert.equal(gone.kind, "failed");

  const detached = await findPullRequest("/w", fakeExec("HEAD\n", list).exec);
  assert.equal(detached.kind, "failed");
});

// --- Merge PR ---

test("Merge PR's confirmation reads the PR and the repository's merge settings in the worktree, with a timeout", async () => {
  const { exec, calls } = fakeGh();
  const confirmation = await prepareMerge("/worktrees/task", 42, exec);
  assert.deepEqual(confirmation, {
    prNumber: 42,
    title: "Add playlist import",
    url: "https://github.com/o/r/pull/42",
    headBranch: "task/playlist-import",
    baseBranch: "main",
    headSha: "0123456789abcdef0123456789abcdef01234567",
    method: "merge",
    checks: "Ready to merge",
    warnings: [],
    blockedReason: null,
    conflicts: false,
  });
  assert.deepEqual(calls.map((c) => c.args), [
    ["pr", "view", "42", "--json", "number,title,url,state,isDraft,mergeable,mergeStateStatus,headRefName,baseRefName,headRefOid,statusCheckRollup,author"],
    ["repo", "view", "--json", "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed"],
  ]);
  for (const call of calls) {
    assert.equal(call.cwd, "/worktrees/task");
    assert.equal(call.timeout, 10_000);
  }
});

test("the merge view reads the PR's checks, the newest of each name, as the board's chip does", async () => {
  const fake = fakeGh();
  fake.gh.pr = {
    ...fake.gh.pr,
    statusCheckRollup: [
      { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/1", startedAt: "2026-11-01T00:00:00Z" },
      { __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://ci/2", startedAt: "2026-11-02T00:00:00Z" },
      { __typename: "StatusContext", context: "lint", state: "PENDING", targetUrl: "https://ci/3" },
    ],
  };
  const view = await readMergeView("/worktrees/task", 42, fake.exec);
  assert.deepEqual(view.checks, [
    { name: "lint", state: "pending", url: "https://ci/3" },
    { name: "CI / test", state: "passed", url: "https://ci/2" },
  ]);
  assert.equal(view.method, "merge");
  assert.equal(view.pr.headRefOid, "0123456789abcdef0123456789abcdef01234567");
});

test("the merge method is a merge commit if allowed, else squash, else rebase", async () => {
  const pick = async (repo: { mergeCommitAllowed: boolean; squashMergeAllowed: boolean; rebaseMergeAllowed: boolean }) => {
    const fake = fakeGh();
    fake.gh.repo = repo;
    return prepareMerge("/w", 42, fake.exec);
  };
  assert.equal((await pick({ mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: true })).method, "merge");
  assert.equal((await pick({ mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: true })).method, "squash");
  assert.equal((await pick({ mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: true })).method, "rebase");
  const none = await pick({ mergeCommitAllowed: false, squashMergeAllowed: false, rebaseMergeAllowed: false });
  assert.equal(none.method, null);
  assert.match(none.blockedReason ?? "", /allows no merge method/);
});

test("a draft, a PR that isn't open any more and conflicts block the merge, with the reason", async () => {
  const blocked = async (pr: Record<string, unknown>) => {
    const fake = fakeGh();
    Object.assign(fake.gh.pr, pr);
    return (await prepareMerge("/w", 42, fake.exec)).blockedReason;
  };
  assert.equal(await blocked({ isDraft: true, mergeStateStatus: "DRAFT" }), "Draft PR: mark it ready on GitHub first");
  assert.equal(await blocked({ state: "MERGED" }), "PR #42 isn't open any more: it has merged");
  assert.equal(await blocked({ state: "CLOSED" }), "PR #42 isn't open any more: it was closed");
  assert.equal(await blocked({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), "Conflicts with main: rebase first");
});

test("the confirmation says when the PR conflicts with its base, so the board can offer a rebase", async () => {
  const conflicts = async (pr: Record<string, unknown>) => {
    const fake = fakeGh();
    Object.assign(fake.gh.pr, pr);
    return (await prepareMerge("/w", 42, fake.exec)).conflicts;
  };
  assert.equal(await conflicts({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }), true);
  assert.equal(await conflicts({ mergeable: "CONFLICTING", isDraft: true, mergeStateStatus: "DRAFT" }), true, "a draft can be rebased too");
  assert.equal(await conflicts({}), false);
  assert.equal(await conflicts({ mergeable: "UNKNOWN" }), false);
  assert.equal(await conflicts({ mergeable: "CONFLICTING", state: "MERGED" }), false, "nothing to rebase once it merged");
});

test("failing checks, missing reviews, a branch behind its base or an unknown mergeability only warn", async () => {
  const warned = async (pr: Record<string, unknown>) => {
    const fake = fakeGh();
    Object.assign(fake.gh.pr, pr);
    const c = await prepareMerge("/w", 42, fake.exec);
    assert.equal(c.blockedReason, null, JSON.stringify(pr));
    return c;
  };
  assert.deepEqual((await warned({ mergeStateStatus: "BLOCKED" })).warnings, ["Checks failing or required reviews missing: GitHub may refuse"]);
  assert.deepEqual((await warned({ mergeStateStatus: "UNSTABLE" })).warnings, ["Some checks are failing: GitHub may refuse"]);
  assert.deepEqual((await warned({ mergeStateStatus: "BEHIND" })).warnings, ["Behind main: GitHub may refuse until the branch is updated"]);
  assert.deepEqual((await warned({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" })).warnings, ["GitHub hasn't worked out yet whether this merges cleanly: it checks when you merge"]);
});

test("gh missing or not signed in reads as such", async () => {
  const fake = fakeGh();
  fake.gh.viewError = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
  await assert.rejects(prepareMerge("/w", 42, fake.exec), /gh wasn't found on the daemon's PATH/);
  fake.gh.viewError = Object.assign(new Error("Command failed"), { code: 4 });
  await assert.rejects(prepareMerge("/w", 42, fake.exec), /gh auth login/);
});

test("merging passes the confirmed head and the method, never --delete-branch, --admin or --auto", async () => {
  const { exec, calls } = fakeGh();
  await mergePullRequest("/worktrees/task", 42, "squash", "0123456789abcdef", exec);
  assert.deepEqual(calls[0]!.args, ["pr", "merge", "42", "--squash", "--match-head-commit", "0123456789abcdef"]);
  assert.equal(calls[0]!.cwd, "/worktrees/task");
  assert.ok(calls[0]!.timeout! > 0);
  for (const flag of ["--delete-branch", "-d", "--admin", "--auto"]) assert.ok(!calls[0]!.args.includes(flag), flag);
});

test("a refused merge throws gh's own words", async () => {
  const fake = fakeGh();
  fake.gh.mergeError = Object.assign(new Error("Command failed"), { code: 1, stderr: "X Pull request o/r#42 is not mergeable: the head commit has changed.\nmore\n" });
  await assert.rejects(mergePullRequest("/w", 42, "merge", "abc", fake.exec), { message: "X Pull request o/r#42 is not mergeable: the head commit has changed.\nmore" });
});

test("a PR looked up by number gives its state and head, asked in the project checkout", async () => {
  const { exec, calls } = fakeExec("main\n", JSON.stringify({ state: "MERGED", headRefOid: "0123abc", baseRefName: "release/2" }));
  assert.deepEqual(await pullRequestByNumber("/repo", 42, exec), { state: "merged", headSha: "0123abc", baseBranch: "release/2" });
  assert.deepEqual(calls[0]!.args, ["pr", "view", "42", "--json", "state,headRefOid,baseRefName"]);
  assert.equal(calls[0]!.cwd, "/repo");
  const open = fakeExec("main\n", JSON.stringify({ state: "OPEN", headRefOid: "0123abc", baseRefName: "main" }));
  assert.equal((await pullRequestByNumber("/repo", 42, open.exec))!.state, "open");
});

test("a PR number gh doesn't know is null; other gh failures throw", async () => {
  const missing = fakeExec("main\n", execError({ code: 1, stderr: "GraphQL: Could not resolve to a PullRequest with the number of 99." }));
  assert.equal(await pullRequestByNumber("/repo", 99, missing.exec), null);
  const offline = fakeExec("main\n", execError({ code: 1, stderr: "error connecting to api.github.com" }));
  await assert.rejects(pullRequestByNumber("/repo", 42, offline.exec), /error connecting/);
});

test("the open PRs based on a branch are listed in the project checkout, and one is moved with gh pr edit", async () => {
  const { exec, calls } = fakeExec("main\n", JSON.stringify([{ number: 9 }, { number: 11 }]));
  assert.deepEqual(await pullRequestsOnBase("/repo", "feat-318", exec), [9, 11]);
  assert.deepEqual(calls[0]!.args, ["pr", "list", "--base", "feat-318", "--state", "open", "--json", "number", "--limit", "100"]);
  assert.equal(calls[0]!.cwd, "/repo");
  const full = fakeExec("main\n", JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ number: i + 1 }))));
  await assert.rejects(pullRequestsOnBase("/repo", "feat-318", full.exec), /100 or more open PRs are based on feat-318/);
  const edit = fakeExec("main\n", "");
  await retargetPullRequest("/repo", 9, "main", edit.exec);
  assert.deepEqual(edit.calls[0]!.args, ["pr", "edit", "9", "--base", "main"]);
  const refused = fakeExec("main\n", execError({ code: 1, stderr: "GraphQL: refused" }));
  await assert.rejects(retargetPullRequest("/repo", 9, "main", refused.exec), /refused/);
});

const adoptable = { number: 205, url: "https://github.com/o/r/pull/205", state: "OPEN", isDraft: false, headRefName: "dependabot/npm_and_yarn/vite-6.1.0", baseRefName: "main", isCrossRepository: false, author: { is_bot: true, login: "app/dependabot" } };

test("an open PR from the same repository can be adopted: its branch and base, asked in the project checkout", async () => {
  const { exec, calls } = fakeExec("main", JSON.stringify(adoptable));
  assert.deepEqual(await pullRequestToAdopt("/repo", 205, exec), { number: 205, url: "https://github.com/o/r/pull/205", branch: "dependabot/npm_and_yarn/vite-6.1.0", base: "main", author: "app/dependabot" });
  assert.deepEqual(calls[0]!.args, ["pr", "view", "205", "--json", "number,url,state,isDraft,headRefName,baseRefName,isCrossRepository,author"]);
  assert.equal(calls[0]!.cwd, "/repo");
});

test("a merged, closed, draft, fork or missing PR can't be adopted, with the reason", async () => {
  const refused = async (gh: string | Error) => {
    try {
      await pullRequestToAdopt("/repo", 205, fakeExec("main", gh).exec);
    } catch (err) {
      return (err as Error).message;
    }
    return "adopted";
  };
  assert.equal(await refused(JSON.stringify({ ...adoptable, state: "MERGED" })), "PR #205 has already merged");
  assert.equal(await refused(JSON.stringify({ ...adoptable, state: "CLOSED" })), "PR #205 is closed");
  assert.equal(await refused(JSON.stringify({ ...adoptable, isDraft: true })), "PR #205 is a draft");
  assert.equal(await refused(JSON.stringify({ ...adoptable, isCrossRepository: true })), "PR #205 comes from a fork");
  assert.equal(await refused(execError({ stderr: "GraphQL: Could not resolve to a PullRequest with the number of 205." })), "No PR #205 in this project's repository");
});

/** A task created for PR #7 on main, judged at its head. */
const facts = { createdForPr: true, prNumber: 7, base: "main", authors: null, trackName: "Deps", worktreeHead: "abc1234def", judged: { sha: "abc1234def" } };

test("a merge step refuses a PR whose checks were all skipped, and takes one with a passed check among skipped ones", () => {
  const pr = { number: 7, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "abc1234def" } as MergeView["pr"];
  const view = (states: ("passed" | "skipped")[]): MergeView => ({ pr, method: "merge", checks: states.map((state, i) => ({ name: `c${i}`, state, url: "" })) });
  assert.equal(autoMergeRefusal(view(["skipped", "skipped"]), facts), "PR #7 has no passed check, so nothing shows it works");
  assert.equal(autoMergeRefusal(view(["skipped", "passed"]), facts), null);
});

test("a merge step refuses a PR with any failed run on its head, even one a later run of the same name passed", () => {
  const run = (conclusion: string, startedAt: string) => ({ __typename: "CheckRun", name: "test", workflowName: "CI", status: "COMPLETED", conclusion, detailsUrl: "", startedAt });
  const pr = { number: 7, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", baseRefName: "main", headRefOid: "abc1234def" } as MergeView["pr"];
  const view = (rollup: MergeView["pr"]["statusCheckRollup"]): MergeView => ({ pr: { ...pr, statusCheckRollup: rollup }, method: "merge", checks: [{ name: "CI / test", state: "passed", url: "" }] });
  const reran = [run("FAILURE", "2026-11-03T09:00:00Z"), run("SUCCESS", "2026-11-03T10:00:00Z")];
  assert.equal(autoMergeRefusal(view(reran), facts), "A run of CI / test failed on this commit (even if a later run passed): merge it from Review");
  const status = { __typename: "StatusContext", context: "ci/circleci", state: "ERROR", targetUrl: "", startedAt: "2026-11-03T09:00:00Z" };
  assert.equal(autoMergeRefusal(view([run("SUCCESS", "2026-11-03T10:00:00Z"), status]), facts), "A run of ci/circleci failed on this commit (even if a later run passed): merge it from Review");
  assert.equal(autoMergeRefusal(view([run("SUCCESS", "2026-11-03T10:00:00Z"), { ...run("SKIPPED", "2026-11-03T10:00:00Z"), name: "docs" }]), facts), null);
});
