# Columns run ordered lists of actions: Done's before hooks first

Status: accepted (FEAT-53). Partly superseded by [ADR 0007](0007-one-hook-model.md): every column's `before` hooks now run in order on this runner.

Done used to run one fixed wrap-up: a snapshot, then archiving the task's workspace. Its only setting was a track-level switch to turn the cleanup off. People wanted to choose the wrap-up per track: keep the worktree, close only the sessions, delete a merged branch, or run a retro agent or a script before cleanup.

The tracker already runs four kinds of thing, each with its own plumbing: agents (column prompts), commands (deploy recipes and checks), built-in steps (snapshot, archive, merge the PR) and human steps. Main has since given columns hooks (decision 49): sessions a column starts on entry or leave. So rather than add more switches to Done, or a second list beside hooks, we name what a column's hooks run an **action**, and Done's wrap-up becomes Done's `before` hooks. It has a kind (agent, command or built-in). It runs in order when the task enters the column, is recorded on the timeline, survives a restart, and ends with one shared result: *done*, *failed*, *held* or *needs you*. A column's hooks are an ordered list of actions, which stops at the first result that isn't *done*. Done's are the first to run in order; other columns' hooks still start all at once on entry. *(Superseded by ADR 0007: every column's hooks now run in order.)*

The kinds share this contract, not an implementation. An agent is a long conversation, a script is a detached process with a time limit, and a built-in is our own code. In a track file they're `agent:`, `script:` and a new hook kind, `builtin:`, which only Done's `before` accepts.

Only Done runs its hooks in order for now. Other columns' hooks, agent columns and Deploy fit the same model (an agent column is a one-action list), but moving them over is left for later. *(Superseded by ADR 0007 for other columns' hooks; agent columns and Deploy are still left for later.)*

## Considered options

- **Fixed switches on Done.** A workspace choice and a delete-branch tick, with any final agent in an ordinary column before Done. Simplest, but each new wish means another bespoke switch, and scripts have no place.
- **A separate `actions:` key on Done, beside hooks.** It was built first, before main had hooks. Two names for one idea: a Done agent action and a hook agent would differ only in where the file lists them.
- **Unify every column now.** Agent columns, Deploy and Done all become action lists at once. This is the end state, but it rewrites the column engine (routing, the visit cap, `continues`, approval gates, deploy runs) in one go, on a board we dogfood daily.
- **Done's before hooks, run in order (chosen).** The model is proved where the need is, the risk stays inside Done, and the file already has the right shape for the other columns to follow.

## Consequences

- Done stops being a column where nothing runs. It can hold a task under Needs you (an agent's question, a held cleanup) or show a failed action, with Retry and Skip.
- Held cleanup is no longer a special case: it's the *held* result of the archive action.
- The track's `cleanup: false` is kept only for compatibility. It reads as "snapshot only", and the editor replaces it with the explicit list.
- Until other columns' hooks, agent columns and Deploy migrate, the tracker runs things two ways: Done's hooks in order with shared results, and everything else as before. The follow-up should converge them on hooks as the action list rather than add a third way. Every column's hooks now run on this runner ([ADR 0007](0007-one-hook-model.md)); agent columns and Deploy stay as they were.
- Commands in track files run unattended. That's acceptable because track files live outside the repo, like deploy recipes, so task agents can't edit them.
