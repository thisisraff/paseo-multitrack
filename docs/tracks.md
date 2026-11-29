# Tracks

A track is a workflow written down: the ordered list of steps a kind of work follows, each one an agent step, a script step or a step of yours. Every task on a track takes its steps. Multitrack starts with three, Feature, Quick fix and Research, and ships more templates that **New track** adds: Bug fix; Spike, which explores whether an idea is feasible; and Dependabot, which merges Dependabot's PRs on its own (see [The Dependabot template](#the-dependabot-template)).

**Edit tracks** on the board opens the track editor: add, remove and reorder steps, write a step's prompt, choose its provider and model, add hooks, or start a track of your own. The editor writes YAML files in `~/.paseo/plugin-data/multitrack/tracks/`, which you can also edit by hand; the `README.md` in that folder describes the whole format.

Feature and Bug fix are inspired by the workflow [Matt Pocock](https://github.com/mattpocock/skills) teaches for working with coding agents: interview until the task is pinned down, plan it, build it test-first, review it; reproduce and diagnose a bug before fixing it. Use them as they are, or take them apart to build your own.

A track file lists its steps under `steps:`. Files written before the rename say `columns:`, and they still load as they are; the editor writes `steps:` the next time you save that track. A file with both keys doesn't load, and says so.

This page covers what a step can run and the built-in QA and Deploy steps. The commands and prompts they use come from each project's file: [The project file](project-file.md).

## The prompt library

The templates are track files too, written as yours are: each agent step names a **library prompt**, such as `prompt: "{prompts.build}"`, so a template reads as an example you can copy. Their text is markdown in the plugin's **shipped library** (`server/library/` in the package), which plugin updates change.

Keep your own markdown files in **your library**, `~/.paseo/plugin-data/multitrack/prompts/`: one `<name>.md` per prompt, the name in lowercase letters, digits and dashes, no subfolders. Any step or hook prompt places one with `{prompts.<name>}`, and a step can mix its own text with references, e.g. a short lead-in and then `{prompts.review}`. A name is looked up in the project file first, then your library, then the shipped library, so to change one prompt for every track you copy the shipped file into your library under the same name and edit it there; plugin updates never overwrite it. Removing it falls back to the shipped one. The folder is read live, so a dropped-in file applies to the next start. A file with any other name is ignored and listed with the track errors on the board.

A library prompt can place other prompts, up to three levels from the step's own text (step → prompt → prompt → prompt). A reference past that, a loop, or a name no project file or library defines stops the step from starting, saying which; an optional step or hook is skipped instead.

Saving a track writes each step's prompt into its file, an unedited one as its template's reference, so the file always says where its text comes from. An older file that leaves a prompt out still inherits the template's, and its next Save writes the reference.

## The Spike template

Spike is for an idea you can't size yet: "could we add to cart in every store?". **New track**, From a template, Spike adds it. Its one agent step, Explore, works in a worktree and asks at most one round of questions, only where your answer changes what it explores. It lists the candidates, probes each, builds a prototype of the most promising ones, and keeps notes in `SPIKE.md` on the task's branch. It opens no pull request.

The task then waits in Decide with a report: a verdict, a feasibility map with evidence it ran, how to run the prototype, what shipping would still take, and suggested follow-ups you can file as tasks. Screenshots, a video or a transcript of the prototype working are attached where there is something to show. From Decide you request changes to send Explore back in ("go deeper on store X"), move the task to another track's step to build on its branch, or finish it.

## Hooks

Any working step, and Done, can run checks each time a task enters it, before its own work starts: its agent, or your step. They run in order, and each waits for the one before. If one fails, the task waits in that step under Needs you with the hook's report, Retry and Skip; the step's agent doesn't start, and on a step you finish yourself Done with and Merge PR wait. Request changes opens with the failing hook's report. A move without automation runs no hooks. Backlog takes none.

```yaml
  - id: build
    name: Build
    before:
      - script: "{commands.lint}"   # a shell command, run in the task's workspace (created if it has none)
        name: Lint                  # optional; the command is the name otherwise
        minutes: 5                  # optional time limit, default 15
      - agent: Look                 # an agent with its own prompt; the name is the hook's name
        prompt: "Check the plan against {outcome.plan}"
        model: haiku                # optional agent settings: provider, model, mode, effort
        provider: claude
        optional: true              # skipped with a note if the project lacks a command or prompt the hook needs
  - id: ship
    name: Ship
    exit: human
    optional: true                  # skipped when every hook is optional and the project defines none of their values
    before:
      - script: "{commands.ship}"
        name: Ship
        confirm: true               # waits for your click, showing the exact command, where it runs, its limit and values
        in: project                 # runs in the project's main checkout, with the main checkout's commands
        optional: true
```

A step's agent settings are its default: a task's **Models** section (on the task page and on the New Task form, where picking another track clears the per-step picks) overrides them for that task, with one setting for all its steps and one per agent step. A hook or Done agent keeps its own settings and takes the task's All steps only for what it leaves out.

A hook that needs a project command or prompt the project doesn't define fails with what to add, unless it's `optional`. A script with `in: project` runs one per project at a time (another task's waits, naming the one running), and its task can't leave the step or be deleted until its result is known; a running one has Stop. A `confirm: true` script never runs unconfirmed: after a failure, Retry asks you again. Exit 0 passes a script; anything else fails it with Retry and Skip, and a timeout or Stop leaves its result unknown. In a script, `{commands.<name>}` is that command's line only. A step prompt can place `{hooks}` to see what this entry's hooks found. A hook agent's report never moves the task: `done` lets the step's own work start, and anything else stops the task there for you.

## Script steps

A step can say `script:` instead of `prompt:`: its own work is that command, run unattended in the task's workspace once its hooks have finished, with the same variables and `{commands.<name>}` as a script hook, `minutes` (default 15) and `optional`. Exit 0 is `done` and any other exit code is `issues`, routed like an agent step's: back to Build's session with the verdict and the output's last lines, for example. A run that ends with no exit code (timed out, couldn't start, stopped, interrupted) waits there for you with Retry. While it runs, the task page shows its output with Stop. A script step takes no prompt, agent settings, `continues`, `changes`, `confirm` or `in`, and its exit is always `auto`.

```yaml
  - id: tests
    name: Tests
    script: "{commands.test}"       # or a command written here: npm test
    routes:
      issues: build                 # a failing run goes back to Build with its output
```

## Merging on its own

A track with `merges: true` ("Merges PRs on its own" in Track settings) may have merge steps: a step with `merge: true`, where Multitrack merges the task's PR itself, the way Merge PR does, with nobody looking. The board and the task page mark such a track "Merges on its own", and a save that turns it on asks you first. `merges: { authors: [app/dependabot] }` merges only those GitHub logins' PRs (matched case-insensitively); Track settings says whose. A task on such a track comes only from a PR (`create_task` with `pr`): New task doesn't offer the track.

A merge step merges only when every one of these holds:

- The PR is open and not a draft.
- GitHub says it's mergeable (it waits up to half a minute while GitHub is still working that out).
- The repository allows a merge method.
- At least one check passed, every other one passed or was skipped, and no run of any check failed on that commit, even one a later run passed.
- The PR's author is on the track's author list, when it has one.
- It's the PR the task was created for, into the base the task was created for.
- Its head is the judged commit: the commit every agent step that passed the task on to the merge step reported `done` at, which is also the worktree's (a commit or push since then refuses it).
- The task reached the step by routing, and you haven't moved it or started one of its sessions by hand since it last left a merge step or started afresh in the track's first step. Otherwise it waits: the card offers Run Merge, which shows what it would merge and asks you to confirm. So a task you drag into QA, or whose QA you start yourself, waits even when QA's `done` routes it into Merge.

Otherwise it notes why on the timeline and follows its `issues` route, which it must have. A merge step takes no prompt, script, hooks, agent settings, `continues`, `changes`, `deploy` or `optional`, and doesn't wait for checks: put a step before it that does.

What follows from it:

- A commit an agent made in Fix merges without anyone reading it, once a later step judged it and the checks passed.
- The PR's branch is deleted on GitHub after the merge, unless "Delete the branch after merging" is off in Multitrack's settings.
- It merges with a merge commit when the repository allows one, else squash, else rebase.
- A task whose PR is closed without merging goes to Done by itself, its running agents stopped, and reads "PR #n closed without merging".
- GitHub's branch protection (required checks and reviews) is the real guard: these checks only add to it.
- A track file that says `merges: true` itself, a copy of Dependabot included, has no author list until you add one.

```yaml
merges: true
steps:
  # …a step that waits for CI, and one that judges the change…
  - id: merge
    name: Merge
    merge: true
    routes:
      done: done
      issues: review                # a PR it won't merge goes to you, with the reason
  - id: review
    name: Review                    # offers Merge PR
```

## The Dependabot template

+ New track → From a template → Dependabot makes a track that merges Dependabot's PRs on its own (`merges: { authors: [app/dependabot] }`): Wait for CI → Fix (when CI is red) → Judge risk → QA → Merge → Done, with Review, a human step, for what the steps send you. Judge risk doesn't go by major or minor: it checks what the update changes against what your repo uses and what CI actually ran, sends a breakage with a small, clear fix back to Fix, has QA try the places that use the dependency in the running product (with the project's qa command; skipped without one), and sends only what needs your decision to Review, where Merge PR is. Its Done archives the workspace, then deletes the branch locally and on GitHub once the PR has merged, whatever "Delete the branch after merging" says. No board gets it unless you make it. [docs/examples/dependabot-intake.md](examples/dependabot-intake.md) is a daily Paseo schedule that files and starts a task for each open Dependabot PR.

## Adopting a PR

An agent's `create_task` can pass `pr: <number>` to file a task for an existing open PR of the project (not a draft, not from a fork). The task works on that PR's branch instead of a new one, and its first step already sees the PR (`MULTITRACK_PR_NUMBER`). A PR that another task not in Done holds is refused, and so is a track that works in the main checkout.

## QA

Feature, Bug fix and Quick fix have a QA step between Review and Tests & QA. Its agent starts the `qa` command's app, records a short video of the changed flow, attaches it with how-to-test steps, and sends a visibly broken flow back to Build (Fix in Bug fix). Without a `qa` command, QA is skipped with a note.

## Feature's Run tests and Merges cleanly

Feature shows one of each kind of step, so it has a script step and a check before a step too:

- **Run tests**, between Build and Review, is a script step running `{commands.test}`. A failing run goes back to Build with its output; a project without a `test` command skips it with a note. When you Request changes with Skip Review, Run tests still runs on the way: only Review is skipped.
- **Merges cleanly** is a script hook that runs first when a task enters Tests & QA. It fetches the task's base branch from `origin` and fails only when the branch would conflict with it, listing the conflicted files; Request changes then opens with that report, and Build rebases. A branch that is only behind passes. When it can't tell (no base branch, no `origin`, the fetch fails, git older than 2.38) it passes with a one-line note. It checks the base branch the task started from, which may differ from the PR's after a retarget, and a fetch that hangs waits up to the hook's 15-minute limit.

If you have your own `feature.yaml` (or a track with `template: feature`) whose Tests & QA lists no `before`, it inherits Merges cleanly. To keep it out, add `before: []` to that step:

```yaml
  - id: test
    name: Tests & QA
    exit: human
    changes: build
    before: []
```

A file that lists its own steps doesn't get Run tests; add the step by hand if you want it.

## Deploy

Feature, Bug fix and Quick fix have Deploy between Tests & QA and Done: an optional step of yours with two optional hooks. If the project defines `prompts.deploy`, a "Deploy plan" agent says what deploying the change takes, in the task's worktree, and deploys nothing. If it defines `commands.deploy`, "Run Deploy…" shows the exact command, where it runs, its time limit and its values, and runs it in the main checkout with `/bin/sh` once you confirm; another task's deploy of the same project makes it wait. With both, the report comes first. With neither, the task passes straight through to Done. Then check the live change and click "Done with Deploy".

The task's PR is normally merged before Deploy: Tests & QA offers "Merge PR" while the PR is open (so does Deploy, if it's still open there). So a deploy command doesn't merge; it pulls the merged change and deploys it. Its exit code says whether the deploy worked: 0 is success. A failed one shows its output and offers Retry, which asks you to confirm again. Nothing is rolled back, and a failed or stopped deploy can be half done, so make the command safe to re-run. When it reaches its time limit, or you stop it, Multitrack stops the command and the result is unknown until you look. Request changes from Deploy, or any human step, after the merge asks the agent for a follow-up PR.

The task's facts reach every script as environment variables, never as text in it:

| Variable | Value |
| --- | --- |
| `MULTITRACK_TASK_ID` | the task's id |
| `MULTITRACK_PR_NUMBER` | the task's PR number (empty when the task has no PR) |
| `MULTITRACK_PR_URL` | the task's PR URL (empty when the task has no PR) |
| `MULTITRACK_BRANCH` | the task's branch |
| `MULTITRACK_BASE` | the branch the task branched off |
| `MULTITRACK_WORKTREE` | the task's worktree |

Multitrack runs inside Paseo's daemon, whose PATH may be minimal: use absolute paths for commands outside `/usr/bin` and `/bin`.
