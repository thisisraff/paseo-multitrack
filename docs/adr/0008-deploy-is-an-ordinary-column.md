# Deploy is an ordinary column

Status: accepted (FEAT-370). Reverses RES-344's choice (rows 13 and 20 of its table) to keep Deploy a step of its own with one recipe per project.

Deploy was the one step the engine knew by name. A column marked `deploy: true`, at most one per track, switched on behaviour no other column could have: a project "recipe" (a command, a deploy check, nothing to deploy, or a prompt), a command run in the main checkout after a word-for-word confirmation, one deploy per project at a time, a guard so the task couldn't leave mid-run, and its own run states, RPCs and UI. Each new need (PR #135's prompt recipe) was one more special case on the same column. A project couldn't build its own Deploy, or two of them (staging, production), from config alone, while QA already worked from config (`{commands.qa}`, `optional: true`) with no QA-specific engine code.

## Decision

- **No behaviour is keyed on a column being Deploy.** What Deploy did is rebuilt from hooks (ADR 0007), hook options and project values that any column can use.
- **The project supplies values, the track decides where they're used.** A project file names `commands:` and, new, `prompts:`; any prompt can use `{prompts.<name>}`. A column lists optional hooks, and whichever the project defines run.
- **Two safety keys on a script hook.** `confirm: true` waits under Needs you for your click on the exact command, where it runs, its time limit and its environment, and asks again if any of them changed. `in: project` runs it in the project's main checkout, one per project at a time, holds the task in the column while it runs, and reads `{commands.x}` from the main checkout's file only.
- **A human column can be `optional: true`**: skipped, with a note, when every one of its hooks is optional and needs a value the project doesn't define.
- **The built-in Deploy** is an optional human column with a "Deploy plan" agent on `{prompts.deploy}` and a confirmed `in: project` script on `{commands.deploy}`.
- **A project file that doesn't read fails what needs a value from it**, rather than reading as "nothing defined": with Deploy optional, that would skip a deploy over a typo.
- **The deploy check is dropped**, with no replacement: `deploy.check` is an error. Older files keep working through aliases: a track's `deploy: true`, a project's `deploy.command`, `deploy.prompt` and `deploy.nothingToDeploy`.
- **Merge PR and Request changes stop special-casing Deploy**: Merge PR on any human step while the PR is open, Request changes after the merge on any human step with a changes column, as a follow-up PR.

## Considered options

- **Keep Deploy special and add each new form to its recipe** (RES-344). Every form stays engine code, and a second deploy column stays impossible.
- **A `steps:`/`uses:` concept in the project file**, where the project names the steps it plugs into. It moves the pipeline's shape into the project; with `commands:` and `prompts:` the track keeps the shape and the project only supplies values.
- **A per-project time limit for the deploy script.** The time limit is the hook's `minutes` in the track; the project's `deploy.timeoutMinutes` is accepted and ignored with a warning.

## Consequences

- Deploy's old machinery (recipe types, `Deploys`' recipe logic, the deploy RPCs, `DeployStep.tsx`) is unreachable and is removed in a follow-up; runs the old code started are still recorded when they finish.
- A broken project file now makes QA fail to start instead of being skipped.
- Tests & QA after a merge now offers Request changes, as a follow-up PR, where it used to hide it.
- The track editor doesn't edit hooks or their keys yet.
