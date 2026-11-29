# Review is one agent

Status: accepted (FEAT-375)

The built-in Review step ran a vendored copy of a multi-agent review loop: reviewer subagents in parallel (one of them through `codex exec`), a judge subagent with bounded context, fixer subagents, a ledger of dismissed findings in the worktree's `.pr-review/`, `claude -p` or `codex exec` when the provider had no subagent tool, and commits titled `fix(review): …`. It was a strong gate on this repo, but it only worked well on a provider with subagents, assumed Codex was installed, wrote its own commit format into your history, and was the longest prompt in the plugin. Review is the step every new user runs, on whatever provider and repo they have (decision 74).

## Decision

- **Review is the column's own agent**, with the column's agent settings, like every other step. It checks that the PR targets the task's base, rebases, then for at most 3 rounds reviews `git diff origin/{task.base}...HEAD`, fixes the blockers and the nits that need only a local change, runs the project's checks (`PROJECT_CHECKS`), commits in the repo's own style and pushes. A failing CI check is a blocker for the next round.
- **It still sends work back.** Work too big for review, and blockers left after the third round, are `issues`, which go back to the column that wrote the code (decision 47). A wrong base, no PR or an unresolvable rebase are `blocked`.
- **It still reports on GitHub.** It posts its report as a PR comment through your own `gh`, from a temporary file, under the banner "🤖 _Automated review by Multitrack's Review step._", and marks the PR ready. Its report is what changed in review, then the updated how-to-test steps that QA follows.
- **The loop is an example.** `docs/examples/review-loop.md` holds the multi-agent loop, unchanged apart from provider names, to paste into a customized track's Review prompt. This repo doesn't use it: its AGENTS.md names an extra reviewer as optional.

## Considered options

- **Keep the loop, made provider-neutral.** It would still need subagents to work as designed, and it is far longer than any other step's prompt for a gain only some repos need.
- **Review without fixing.** Review would only list findings and send them all back to Build. That doubles the sessions for every nit, and loses the "fix what you find" that made Review useful.
- **No round cap.** One agent reviewing its own fixes can loop. Three rounds is enough to fix and recheck, and what's left is better handed back with notes.

## Consequences

- One agent reviewing a change is a weaker gate than independent reviewers and a judge. A repo that wants the stricter gate customizes its Review prompt with the example.
- Review no longer writes `.pr-review/`. `.pr-review/` stays among the scratch folders a cleanup ignores, so a copy left by an old Review never holds one, and nothing deletes those copies.
