Multitrack is a board that runs coding agents through your workflows. Every task follows a track: a fixed list of steps where each one is an agent with its own prompt, a shell command, or you. Agent steps work in the task's git worktree, with the task and what earlier steps reported. It ships with tracks for features, quick fixes and research, and you can change any of them or write your own. The board shows every task, the step it is at, and which ones wait for you.

## How it works

A track is a file that lists its steps in order, and every task on it takes those steps. Each agent step runs from its own prompt, with the task and what earlier steps reported. Multitrack starts with three tracks:

- **Feature**: Define, Plan, Build, Run tests, Review, QA, Tests & QA, Deploy.
- **Quick fix**: Build, Review, QA, Tests & QA, Deploy.
- **Research**: Research, Decide. No code changes.

A fourth, Bug fix (Diagnose, Fix, Review, QA, Tests & QA, Deploy), is a template you can add from the track editor. So is Spike (Explore, Decide), which explores whether an idea is feasible and hands you a prototype and a report. So is Dependabot (Wait for CI, Fix, Judge risk, QA, Merge, and Review for what needs you), which merges the Dependabot PRs it judges safe on its own; its Done deletes the branch locally and on GitHub once the PR has merged, whatever "Delete the branch after merging" says.

A track can merge PRs on its own: its Merge step merges the task's PR with nobody looking. It merges only an open, non-draft, mergeable PR whose repository allows a merge method, with at least one passed check and no failed run, by an author on the track's list when it has one, that is the PR and base the task was created for, at the commit an earlier step judged, and only when the task got there by routing, with no move or start by hand since the task last left a merge step or started afresh. So a fix an agent commits merges unseen once it's judged and green; the branch is deleted on GitHub unless you turn that off; a merge commit is preferred over squash, then rebase; a PR closed without merging ends its task; and GitHub's branch protection stays the real guard. A copy of the Dependabot track has no author list until you add one. The board marks such a track "Merges on its own", and tasks on it come only from PRs.

In a Quick fix task, Build's agent makes the change in a new worktree, pushes the branch and opens a draft pull request. Review's agent reviews the pull request, fixes what it finds, comments on it and marks it ready. QA's agent starts your app, records the changed flow and attaches the video. Tests & QA is your step: you try the change, then merge the pull request or send it back with feedback. Deploy runs your project's deploy command after you confirm the exact command. At Done the workspace is archived and its worktree removed.

A task that needs you is listed under Needs you, with what it waits for: a question from an agent, a plan to approve, a permission request, a failed step, or a step that is yours.

Tracks are yours to change. The track editor adds, removes and reorders steps, sets a step's prompt, provider and model, and adds checks that run before a step. A step can be an agent, a shell command or a step you do yourself.

## Setup

- Paseo 0.17.4 or later, on macOS or Linux. Windows is not supported.
- Node 22.18 or later, with npm on the daemon's PATH: Paseo installs the plugin's dependencies with npm.
- A git repository that is a Paseo project, with GitHub as its forge.
- The `gh` CLI, installed and signed in on the machine the Paseo daemon runs on.
- At least one agent provider enabled in Paseo. The first time you open Multitrack, you pick the provider and the permission mode its agents start in.
- Optional, per project: a `.paseo/multitrack.yaml` file in the repository with the commands for its tests, for starting its app (which enables QA recordings) and for deploying.

## Capabilities and data access

- **Agent sessions.** It starts agent sessions on the providers you choose. The task's title and description, the step's prompt and the reports of earlier steps are sent to that provider as the agent's prompt, and the agent reads and changes the code in the task's worktree.
- **Tools on every agent session.** Its MCP server is attached to every agent session Paseo starts on the host, not only the sessions of tasks, with its tools approved in advance. Any agent can look up tasks, and file one when you ask it to.
- **Git and GitHub.** It creates a branch and a worktree per task. Agents push branches and open draft pull requests, and Review comments on the pull request and marks it ready, through your own `gh` sign-in. Merge PR merges the pull request and, by default, deletes its branch on GitHub.
- **Shell commands.** A track's script steps and checks run with `/bin/sh` without asking, unless the track marks them as needing confirmation. Deploy's command runs in the project's main checkout, and only after you confirm the exact command.
- **Software it downloads.** In a project whose file defines a `qa` command, the QA step's agent installs Playwright from npm into a `.qa/` folder in the task's worktree, unless the project has its own, and downloads Chromium into Playwright's per-machine cache. A project without a `qa` command gets neither.
- **Cleanup.** Reaching Done archives the task's workspace and removes its worktree, unless that would lose uncommitted or unpushed work or stop a running session. The branch is kept.
- **Storage.** The database, attachments, tracks and backups are kept in `~/.paseo/plugin-data/multitrack/` on the daemon's host. A backup is taken daily and before each schema migration. Nothing is sent anywhere by the plugin itself; what agents and `gh` send goes to your providers and to GitHub.

## Limits

- Tracks are global to the machine, not per repository.
- GitHub is the only supported forge.
- Agents run in their provider's default permission mode unless you save another, so an unattended step can stop and wait for you to grant a permission.
- Removing the plugin leaves its data folder, the task branches, the worktrees and the sessions in place.
