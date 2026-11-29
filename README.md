# Multitrack

**Keep every agent on track.** Multitrack is a board for coding agents, built on [Paseo](https://paseo.sh). Every task follows a track: a fixed list of steps where each one is an agent with its own prompt, a shell command, or you. It ships with tracks for features, quick fixes and research, and you can change any of them or write your own. A feature ends as a PR that was planned, built, reviewed and recorded working, the way you decided it should be.

![The board: tasks on their tracks, agents working, and what needs you at the top](assets/board.png)

## Why

Leave a coding agent alone with a task and you get a different process every time. Sometimes it plans, sometimes it dives in. Sometimes it tests, sometimes it says "done" without running anything. Good results come from a process, and a process only helps if it's followed every time.

- **Your workflows, written down.** A track is a list of steps in a file you can read, change and share. Start from Feature, Quick fix and Research, add Bug fix or Spike, or write your own.
- **Every task takes its track's steps.** Each step runs from its own prompt, with the task and what earlier steps reported, so the process doesn't depend on how a conversation went.
- **It stops where you tell it to.** Approve a plan before anything is built. Answer an agent's question from the board. Send work back with "Request changes". The tracks it starts with wait for you to merge and deploy.
- **One board for all of it.** Every task, its step and the agent on it, across your projects.

How it came about: [docs/brief.md](docs/brief.md).

![The track editor: a track's steps and the routes between them](assets/track-editor.png)

## See it work

One Feature task on a sample project, from the board. Define's agent asks a question, Plan waits for your approval, then Build, Run tests, Review and QA run in order. You watch QA's recording, send the task back once with Request changes, then merge the PR and confirm the deploy command. Tasks on the Quick fix and Research tracks move alongside it.

[![Demo: a Feature task answers a question, gets its plan approved, is built, tested, reviewed and recorded, sent back once, then merged and deployed](docs/media/demo.gif)](assets/demo.mp4)

## What you get

- **QA recordings**: once the project says how to start your app, an agent records the changed flow and attaches the video with how-to-test steps.
- **Any provider on any step**: Claude, Codex, OpenCode or whatever Paseo has, with the model, mode and effort you choose. Build with one, review with another.
- **A worktree, a branch and a PR per code task**, so tasks don't step on each other. The task page shows the PR, its size and its checks.
- **Review in rounds**: the review agent reviews the PR, fixes what it finds, comments on the PR and marks it ready.
- **Deploy with a confirmation**: your deploy command runs only after you've seen and confirmed the exact command.
- **A track editor**: a visual editor for steps, prompts, hooks and script steps, saved as YAML files, with Bug fix, Spike and Dependabot templates to add.
- **Tools for every agent**: any agent in Paseo can look up tasks or file one ("make that a task").

The Feature and Bug fix tracks are inspired by the workflow [Matt Pocock](https://github.com/mattpocock/skills) teaches for working with coding agents.

![A task that's yours to try: QA's recording of the change, and the button that merges its PR](assets/task.png)

## Install

You need [Paseo](https://paseo.sh) 0.17.4 or later on macOS or Linux, Node 22.18 or later with npm on the daemon's PATH, and the [`gh` CLI](https://cli.github.com) signed in. The full list is in [Getting started](docs/getting-started.md#requirements).

Install it from Paseo's plugin directory in the app. To install from the command line instead, first turn plugins on in Paseo's Settings › Plugins (they're off until then, and a plugin installed while they're off stays disabled), then run:

```sh
paseo plugin install github:thisisraff/paseo-multitrack
```

Then open **Multitrack** in Paseo's sidebar, pick a provider, and click **New task**. [Getting started](docs/getting-started.md) walks through the first one.

## Documentation

- [Getting started](docs/getting-started.md): requirements, install, your first task, setting up a project.
- [The project file](docs/project-file.md): a project's commands and prompts (`.paseo/multitrack.yaml`).
- [Tracks](docs/tracks.md): hooks, script steps, QA and Deploy, and changing a track.
- [MCP tools](docs/mcp-tools.md): the tools agents get, what each changes and what it refuses.
- [DESIGN.md](DESIGN.md): the glossary and the design decisions. [AGENTS.md](AGENTS.md): working on this repo.

## What it does on your machine

- **Its MCP tools are on every agent session on the host**, not only task sessions: any agent Paseo starts gets Multitrack's MCP server attached and its tools preapproved (so any agent can, for example, file a task).
- **Agents it starts run in their provider's own default permission mode** unless you save one, so an unattended step may stop and wait for you to grant permission. The first time you open Multitrack, provider setup asks which provider and mode to use before the board shows. Change both later on the plugin's settings screen.
- **Agents push branches, open draft PRs, and Review comments on the PR and marks it ready.**
- **Reaching Done archives the workspace and removes its worktree**, unless that would lose work (uncommitted or unpushed changes, a running session). The local branch is kept.
- **Merge PR deletes the PR's branch on GitHub** by default (settings: "Delete the branch after merging").
- **A track with `merges: true` merges PRs without asking you**, in its merge steps, and moves a task whose PR was closed without merging to Done. No built-in track has it; a track made from the Dependabot template does, and its Done deletes the branch locally and on GitHub once the PR has merged, whatever "Delete the branch after merging" says.
- **A track's `script:` hooks and script steps run without confirmation** when a task enters their step, unless a hook is marked `confirm: true` (a script step can't be). Deploy's `commands.deploy` runs only after you confirm the exact command.
- **The QA step installs Playwright** into `.qa/` in the task's worktree, unless the project has its own, **and downloads Chromium** into Playwright's per-machine cache.

## Where data lives, upgrading, uninstalling

Everything Multitrack keeps is in `~/.paseo/plugin-data/multitrack/`: the database, attachments, your tracks (`tracks/*.yaml`) and backups. A backup is taken daily and before each schema migration, so an upgrade can be undone; Multitrack's error screen gives the restore command. `paseo plugin remove multitrack` leaves that folder, the `task/*` branches, the worktrees and the sessions in place.

## Not built yet

- Per-repo tracks: tracks are global to the machine.
- `after` hooks.
- Forges other than GitHub.
- Windows.

## Licence

[GPL-3.0-or-later](LICENSE). Some shipped prompts adapt MIT-licensed text: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
