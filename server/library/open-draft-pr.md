## Finish

1. Commit your work on this branch.
2. Fetch and rebase this branch onto `origin/{task.base}`. Resolve conflicts keeping both sides' intent, and follow what the repo's agent instructions say about rebasing.
3. {prompts.project-checks}
   Fix what fails and commit the fixes.
4. Push the branch (with `--force-with-lease` if the rebase rewrote commits already pushed) and open a **draft** pull request against `{task.base}` with the task title as its title and your report (below) as its body. If this branch already has a PR (`gh pr view`), update its body instead of opening another.
5. Report `blocked` saying why if the base branch shows as "(unknown base branch)", if the rebase has conflicts you can't resolve (run `git rebase --abort` first, and don't push), or if the push or `gh` fails. Don't guess a base.
