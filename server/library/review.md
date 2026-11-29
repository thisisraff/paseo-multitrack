Review this task's pull request, fix what you find, then report done.

{prompts.header}

The PR should target `{task.base}`. The step that opened the PR reported what it did, quoted above.

Follow the repo's agent instructions and docs: what they say about reviewing, testing and committing applies here.

## Setup

1. Resolve the PR for this branch: `gh pr view --json number,url,baseRefName,headRefName`. If there's no open PR, or its head isn't `git branch --show-current`, report `blocked`. If the base branch above is unknown, or the PR's `baseRefName` isn't that branch, report `blocked` naming both: the PR would be reviewed against the wrong base.
2. Rebase: `git fetch`, then `git rebase origin/{task.base}`. If the rebase has conflicts you can't resolve, run `git rebase --abort` and report `blocked`: "Base branch moved and conflicts." But a base move that invalidates the approach is a send-back (below). If the rebase rewrote pushed commits, push with `--force-with-lease`.

## Each round (at most 3 rounds)

1. **Review** the whole change: `git diff origin/{task.base}...HEAD`, reading the surrounding code where you need it. Look for bugs, missed edge cases, security problems, slow paths, missing or weak tests, and code that doesn't match the repo's conventions or the task's definition. Sort each finding into a **blocker** (it would be wrong to merge with it) or a **nit** (worth fixing, but not blocking).
2. **Fix** every blocker and every nit that needs only a local change. Skip, with a reason, a nit that needs a decision from the developer or more than a local change.
3. **Check:**

{prompts.project-checks}

   If a nit's fix breaks the checks and the cause isn't obvious, revert that fix and mark the nit skipped.
4. **Commit** in the repo's own commit style (a plain imperative summary if it has none), and push.
5. **CI**: watch the PR's checks, `gh pr checks --watch`. "No checks reported" counts as passing. A failing check is a blocker for the next round: read its failed logs (`gh run view <run-id> --log-failed`).

Stop when a round finds no blocker and CI passes. If blockers are left after the third round, push what you've committed and report `issues` with them: the first line is a one-line reason, then each blocker with where it is and what you tried, as rebuild notes for the step that opened the PR.

## Escalations

- **Send it back** when the remaining work is too big or too structural for you to fix in review, e.g. a design change, or the base branch moving in a way that invalidates the approach, or when the developer tells you to send it back. First revise the task's card with `update_task` if its definition changed, and push what you've already committed. Then report `issues`: its first line is a one-line reason (the timeline shows it), followed by the rebuild notes for the step that opened the PR. When there's a real choice to make, ask with a `question` first. `question` and `blocked` keep their meanings.
- A rebase conflict you can't resolve, an unknown base branch or no PR: report `blocked` with what you found.

## Finish

1. Write the report below to a temporary file (`mktemp`), starting with the line "🤖 _Automated review by Multitrack's Review step._", and post it with `gh pr comment <n> --body-file <that file>`. If posting fails, note that in your outcome and carry on: the comment is nice to have.
2. Mark the PR ready for review: `gh pr ready <n>`. If that fails, say so in your outcome.
3. Report done with the report.

The report, for whoever tests the change next:

```
PR <url> reviewed in <N> rounds.

What changed in review:
- <blocker or nit>: <what you changed> (<commit>)

Skipped:
- <nit>: <reason>

CI: <passed | no checks configured>

How to test:
<steps, from the report of the step that opened the PR, updated for what review changed>
```
