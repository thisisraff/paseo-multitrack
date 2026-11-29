import { test } from "node:test";
import assert from "node:assert/strict";
import { failedRuns, pullRequestFromList, prCheckCounts, prKeptFresh, prLabel, prTransition, type PrCheckState, type PrState, type PullRequest } from "../shared/pull-request.ts";

const pr = (number: number, state: PrState): PullRequest => ({ number, url: `https://github.com/o/r/pull/${number}`, state });

test("a first-seen PR is opened, in its own state", () => {
  assert.equal(prTransition(null, pr(42, "draft")), "PR #42 opened (draft)");
  assert.equal(prTransition(null, pr(42, "open")), "PR #42 opened");
  assert.equal(prTransition(null, pr(42, "merged")), "PR #42 merged");
  assert.equal(prTransition(null, pr(42, "closed")), "PR #42 closed without merging");
});

test("a newer PR on the same branch is a new PR", () => {
  assert.equal(prTransition(pr(42, "closed"), pr(43, "draft")), "PR #43 opened (draft)");
  assert.equal(prTransition(pr(42, "closed"), pr(43, "open")), "PR #43 opened");
});

test("state changes of the same PR", () => {
  assert.equal(prTransition(pr(42, "draft"), pr(42, "open")), "PR #42 marked ready");
  assert.equal(prTransition(pr(42, "open"), pr(42, "draft")), "PR #42 moved back to draft");
  assert.equal(prTransition(pr(42, "open"), pr(42, "merged")), "PR #42 merged");
  assert.equal(prTransition(pr(42, "draft"), pr(42, "merged")), "PR #42 merged");
  assert.equal(prTransition(pr(42, "open"), pr(42, "closed")), "PR #42 closed without merging");
  assert.equal(prTransition(pr(42, "closed"), pr(42, "open")), "PR #42 reopened");
  assert.equal(prTransition(pr(42, "closed"), pr(42, "draft")), "PR #42 reopened");
});

test("nothing changed is no transition", () => {
  for (const state of ["draft", "open", "merged", "closed"] as const) assert.equal(prTransition(pr(42, state), pr(42, state)), null);
});

test("the chip calls an open PR ready", () => {
  assert.equal(prLabel(pr(42, "draft")), "PR #42 · draft");
  assert.equal(prLabel(pr(42, "open")), "PR #42 · ready");
  assert.equal(prLabel(pr(42, "merged")), "PR #42 · merged");
  assert.equal(prLabel(pr(42, "closed")), "PR #42 · closed");
});

const GH_SIZE = { additions: 1, deletions: 2, changedFiles: 3 };

test("the newest PR in gh's list wins, with gh's states mapped", () => {
  const list = [
    { number: 7, url: "https://github.com/o/r/pull/7", state: "CLOSED", isDraft: false, ...GH_SIZE },
    { number: 12, url: "https://github.com/o/r/pull/12", state: "OPEN", isDraft: true, ...GH_SIZE },
    { number: 9, url: "https://github.com/o/r/pull/9", state: "MERGED", isDraft: false, ...GH_SIZE },
  ];
  assert.deepEqual(pullRequestFromList(list)?.pr, { number: 12, url: "https://github.com/o/r/pull/12", state: "draft" });
  assert.equal(pullRequestFromList([list[0]!])?.pr.state, "closed");
  assert.equal(pullRequestFromList([list[2]!])?.pr.state, "merged");
  assert.equal(pullRequestFromList([{ ...list[1]!, isDraft: false }])?.pr.state, "open");
  assert.equal(pullRequestFromList([]), null);
});

test("the lookup's size is gh's files, additions and deletions", () => {
  const found = pullRequestFromList([{ number: 12, url: "u", state: "OPEN", isDraft: false, additions: 446, deletions: 69, changedFiles: 17 }]);
  assert.deepEqual(found?.size, { files: 17, additions: 446, deletions: 69 });
});

test("the lookup says whether the PR conflicts with its base, and null while GitHub doesn't know", () => {
  const pr = { number: 12, url: "u", state: "OPEN", isDraft: false, ...GH_SIZE, baseRefName: "main" };
  assert.equal(pullRequestFromList([{ ...pr, mergeable: "CONFLICTING" }])?.conflicts, true);
  assert.equal(pullRequestFromList([{ ...pr, mergeable: "MERGEABLE" }])?.conflicts, false);
  assert.equal(pullRequestFromList([{ ...pr, mergeable: "UNKNOWN" }])?.conflicts, null);
  assert.equal(pullRequestFromList([pr])?.conflicts, null);
  assert.equal(pullRequestFromList([pr])?.base, "main");
});

test("gh output that isn't a PR list is refused", () => {
  assert.throws(() => pullRequestFromList({ message: "nope" }));
  assert.throws(() => pullRequestFromList([{ number: 1, url: "u", state: "WEIRD", isDraft: false, ...GH_SIZE }]));
});

const withRollup = (statusCheckRollup: unknown) => [{ number: 12, url: "https://github.com/o/r/pull/12", state: "OPEN", isDraft: false, ...GH_SIZE, statusCheckRollup }];
const checksOf = (statusCheckRollup: unknown) => pullRequestFromList(withRollup(statusCheckRollup))!.checks;
/** This repo's real output, from `gh pr list --json statusCheckRollup`. */
const checkRun = (fields: Record<string, unknown> = {}) => ({
  __typename: "CheckRun",
  completedAt: "2026-11-03T09:16:56Z",
  conclusion: "SUCCESS",
  detailsUrl: "https://github.com/o/r/actions/runs/1/job/2",
  name: "Typecheck & test",
  startedAt: "2026-11-03T09:14:10Z",
  status: "COMPLETED",
  workflowName: "CI",
  ...fields,
});
/** gh's documented shape for a commit status: this repo has no live example. */
const commitStatus = (fields: Record<string, unknown> = {}) => ({
  __typename: "StatusContext",
  context: "ci/circleci",
  startedAt: "2026-11-03T09:14:10Z",
  state: "SUCCESS",
  targetUrl: "https://circleci.com/job/1",
  ...fields,
});

test("a check run maps to the name GitHub shows, its state and its link", () => {
  assert.deepEqual(checksOf([checkRun()]), [{ name: "CI / Typecheck & test", state: "passed", url: "https://github.com/o/r/actions/runs/1/job/2" }]);
  assert.equal(checksOf([checkRun({ workflowName: "" })])[0]!.name, "Typecheck & test");
});

test("check run states", () => {
  const cases: [Record<string, unknown>, PrCheckState][] = [
    [{ conclusion: "SUCCESS" }, "passed"],
    ...["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].map((conclusion): [Record<string, unknown>, PrCheckState] => [{ conclusion }, "failed"]),
    ...["SKIPPED", "NEUTRAL", "STALE"].map((conclusion): [Record<string, unknown>, PrCheckState] => [{ conclusion }, "skipped"]),
    ...["QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "PENDING"].map((status): [Record<string, unknown>, PrCheckState] => [{ status, conclusion: "" }, "pending"]),
  ];
  for (const [fields, state] of cases) assert.equal(checksOf([checkRun(fields)])[0]!.state, state, JSON.stringify(fields));
});

test("a commit status maps onto the same name, state and link", () => {
  assert.deepEqual(checksOf([commitStatus()]), [{ name: "ci/circleci", state: "passed", url: "https://circleci.com/job/1" }]);
  const cases: [string, PrCheckState][] = [["SUCCESS", "passed"], ["FAILURE", "failed"], ["ERROR", "failed"], ["PENDING", "pending"], ["EXPECTED", "pending"]];
  for (const [state, expected] of cases) assert.equal(checksOf([commitStatus({ state })])[0]!.state, expected, state);
});

test("a commit status with no link opens the PR instead", () => {
  assert.equal(checksOf([commitStatus({ targetUrl: "" })])[0]!.url, "https://github.com/o/r/pull/12");
});

test("no rollup is no checks", () => {
  assert.deepEqual(checksOf(null), []);
  assert.deepEqual(checksOf(undefined), []);
  assert.deepEqual(checksOf([]), []);
});

test("a re-run replaces the earlier attempt of the same check, whatever order gh lists them", () => {
  const failed = checkRun({ conclusion: "FAILURE", startedAt: "2026-11-03T09:00:00Z" });
  const rerun = checkRun({ conclusion: "SUCCESS", startedAt: "2026-11-03T10:00:00Z" });
  assert.deepEqual(checksOf([failed, rerun]).map((c) => c.state), ["passed"]);
  assert.deepEqual(checksOf([rerun, failed]).map((c) => c.state), ["passed"]);
});

test("a re-run still waiting to start replaces its completed attempt, whatever order gh lists them", () => {
  for (const conclusion of ["FAILURE", "SUCCESS"]) {
    const earlier = checkRun({ conclusion, startedAt: "2026-11-03T09:00:00Z" });
    for (const startedAt of [null, undefined, "", "0001-01-01T00:00:00Z"]) {
      const queued = checkRun({ status: "QUEUED", conclusion: "", startedAt });
      assert.deepEqual(checksOf([earlier, queued]).map((c) => c.state), ["pending"], `${conclusion} then ${startedAt}`);
      assert.deepEqual(checksOf([queued, earlier]).map((c) => c.state), ["pending"], `${startedAt} then ${conclusion}`);
    }
  }
});

test("checks sort failed, pending, skipped, passed, then by name", () => {
  const checks = checksOf([
    checkRun({ name: "b", conclusion: "SUCCESS" }),
    checkRun({ name: "a", conclusion: "SUCCESS" }),
    checkRun({ name: "s", conclusion: "SKIPPED" }),
    checkRun({ name: "p", status: "QUEUED", conclusion: "" }),
    checkRun({ name: "f", conclusion: "FAILURE" }),
  ]);
  assert.deepEqual(checks.map((c) => c.name), ["CI / f", "CI / p", "CI / s", "CI / a", "CI / b"]);
});

test("gh's ordering and timestamps don't change the stored checks", () => {
  const a = checkRun({ name: "a" });
  const b = checkRun({ name: "b", conclusion: "FAILURE" });
  assert.deepEqual(checksOf([b, a]), checksOf([a, { ...b, startedAt: "2026-11-03T11:00:00Z", completedAt: "2026-11-03T11:01:00Z" }]));
});

test("the counts follow the rows' order and leave out states with none", () => {
  const of = (...states: PrCheckState[]) => prCheckCounts(states.map((state, i) => ({ name: `c${i}`, state, url: "u" })));
  assert.deepEqual(of("passed", "skipped", "passed", "pending", "failed"), [
    { state: "failed", count: 1 },
    { state: "pending", count: 1 },
    { state: "skipped", count: 1 },
    { state: "passed", count: 2 },
  ]);
  assert.deepEqual(of("passed", "passed"), [{ state: "passed", count: 2 }]);
  assert.deepEqual(of(), []);
});

test("PR checks are kept fresh only while the PR is open or draft and the task has a workspace and is neither in Done nor archived", () => {
  const kept = (state: PrState | null, stepId = "build", archivedAt: string | null = null, workspaceId: string | null = "wks_1") => prKeptFresh({ pr: state && pr(42, state), stepId, archivedAt, workspaceId });
  assert.equal(kept("open"), true);
  assert.equal(kept("draft"), true);
  assert.equal(kept("merged"), false);
  assert.equal(kept("closed"), false);
  assert.equal(kept(null), false);
  assert.equal(kept("open", "done"), false);
  assert.equal(kept("open", "build", "2026-11-03T09:00:00Z"), false);
  assert.equal(kept("open", "build", null, null), false);
});

test("every failed run counts for a merge step, while the checks still show the newest run of each name", () => {
  const failed = checkRun({ conclusion: "FAILURE", startedAt: "2026-11-03T09:00:00Z" });
  const rerun = checkRun({ conclusion: "SUCCESS", startedAt: "2026-11-03T10:00:00Z" });
  assert.deepEqual(failedRuns([failed, rerun]), ["CI / Typecheck & test"]);
  assert.deepEqual(checksOf([failed, rerun]).map((c) => c.state), ["passed"]);
  assert.deepEqual(failedRuns([rerun, commitStatus({ state: "FAILURE" }), checkRun({ status: "IN_PROGRESS", conclusion: "" })]), ["ci/circleci"]);
});

test("with a number, the list gives that PR even when a newer one is open on the branch, and none when it's missing", () => {
  const listed = [
    { number: 205, url: "u/205", state: "CLOSED", isDraft: false, ...GH_SIZE },
    { number: 230, url: "u/230", state: "OPEN", isDraft: false, ...GH_SIZE },
  ];
  assert.deepEqual(pullRequestFromList(listed, 205)?.pr, { number: 205, url: "u/205", state: "closed" });
  assert.equal(pullRequestFromList(listed)?.pr.number, 230);
  assert.equal(pullRequestFromList(listed, 7), null);
});
