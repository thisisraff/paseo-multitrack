# One hook runner for every column

Status: accepted (FEAT-365, Part B of FEAT-364)

ADR 0003 made Done's `before` hooks an ordered list of actions with shared results, and left the other columns on decision 49's runner, which only started agents beside the column's own work. That runner didn't wait for them, a failure went unnoticed, scripts were refused, and several ways into a column (Create and start, send-backs, Request changes) skipped them. So a check such as lint couldn't gate Build, and ADR 0003's follow-up was to converge every column on the action list instead of adding a third way.

## Decision

- **One runner.** Done's ordered runner (`ColumnHooks`, `server/column-hooks.ts`) runs every column's `before` hooks, with the same keys everywhere: an agent with a prompt or a script with a time limit, a name, an agent's settings, and `optional`. Built-ins stay Done's, `after` stays refused, Backlog takes none.
- **Every entry runs them, and the column's own work waits.** Every way into a column hands its entry, with the work that entry brings (the composer's picks, feedback on its way in, the run's request), to the runner. Once the list has finished, the column's own work runs: its agent, the rework, or Deploy's check; a human step waits for you. A move without automation runs nothing.
- **A failing hook stops the task in the column**, under Needs you, with Retry and Skip on any column. Starting the column's agent by hand, Done with and Merge PR are refused until the list has finished. Feedback waits with the list, and leaving the column drops it with a note.
- **The work is kept with the list and taken once.** It's stored on the wrap-up (`wrapups.pending`) so a restart keeps it, and handed out by `Store.takePending` only while that list is the task's current one. It runs only after the task's chain settles, since it may route into the next column and run that column's list.
- **A column without hooks makes no list**, and does its own work at once, so tracks without hooks behave exactly as before, errors thrown to the caller included.
- **Hooks can make the workspace** a task doesn't have yet, as the column's agent would; Done's still never do. A hook needing a project command the project lacks fails, or with `optional` is skipped. `{hooks}` shows a prompt what this entry's hooks found.

## Considered options

- **Keep hooks beside the column's work, and add a "blocking" flag.** It would be a third way of running things, the one ADR 0003 asked the follow-up to avoid, and every display would still need to tell the two apart.
- **Render the rework block on entry and keep it with the list.** A hook may create the workspace, so the base branch and whether a worktree is created are only known once the hooks finish; the inputs are kept instead and the block is rendered on delivery.
- **Run the column's own work from inside the runner's chain.** Its work can route, which enters the next column and calls the runner again for the same task, deadlocking the chain; it runs after the chain settles instead.

## Consequences

- Done and the other columns share one contract, one set of buttons (`task.done-actions`) and one set of views; Done keeps its snapshot, built-ins, holds and Clean up anyway.
- A deferred start that fails can't throw to anyone: it leaves a timeline note, and Request changes sends the task back to the human step, as a failed start always has.
- The track editor doesn't edit hooks yet, and `wait: false` hooks are left for when a need shows up.
