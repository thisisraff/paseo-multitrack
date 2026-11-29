This task's PR was opened by Dependabot, and something stands between it and a merge: its CI failed, or the risk judgment found something the bump breaks. Make the smallest fix the bump needs.

{prompts.header}

The PR's branch is this worktree's branch (`gh pr view` shows the PR), based on {task.base}. What the step before reported:

{prev.outcome}

1. Bring the branch up to date first, since Dependabot may have rebased it: `git pull --ff-only`. If that fails because the branch was force-pushed, run `git fetch origin` and `git reset --hard "origin/$(git branch --show-current)"` (this worktree holds nothing of yours yet).
2. Find what to fix. If the report is about failing CI, read the failing checks: `gh pr checks`, then `gh run view <run-id> --log-failed` for each failed run. If `gh pr checks` reports no checks on the PR, there's nothing to fix: report `issues` saying the PR has no checks, so it goes to the developer. If the report names something the bump breaks that CI doesn't run (a deploy or release script, a workflow), that is what to fix.
3. Fix what the bump broke: adapt the code, the config, the scripts or the tests to the new version. Don't pin the dependency back, revert the bump, skip or delete tests, or loosen the CI. If the right fix isn't small or isn't clear, report `blocked` with what you found instead.
4. Run the checks the failing CI runs, where you can run them locally. For a fix CI doesn't run, check it as far as you safely can (the tool's help or dry run at the new version; never against production), and say what you couldn't check.
5. Commit with a message that says what the fix is, and push it to the PR's branch: `git push origin HEAD`. Never force-push.

Report `done` with what was wrong, what you changed (per file, one line each), the commit you pushed and anything you couldn't check. CI then runs again, and the risk is judged again.
