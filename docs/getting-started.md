# Getting started

From nothing to your first task on the board, then how to tell Multitrack about a project.

## Requirements

- Paseo 0.17.4 or later (`requirements.paseo` in `paseo-plugin.json`).
- macOS or Linux. Script hooks, Deploy's command included, run with `/bin/sh` in their own process group. Windows isn't supported.
- A git repository that is a Paseo project. Tasks get a `task/*` branch and a worktree of it.
- GitHub as the forge, with the [`gh` CLI](https://cli.github.com) installed and signed in on the machine the Paseo daemon runs on. Set `GH_CLI` to its path if the daemon can't find it.
- At least one agent provider enabled in Paseo (Claude, Codex, OpenCode, a custom one…). Multitrack offers whichever Paseo has available.
- Node 22.18 or later, with `npm` on the daemon's PATH: Paseo installs the plugin's dependencies with npm, the QA step installs Playwright with it, and the restore script runs on Node.
- The `paseo` CLI reachable by the daemon, used to stop agents. Set `PASEO_CLI` to its path if it isn't on the daemon's PATH.

## Install

Install it from Paseo's plugin directory in the app. To install from the command line instead, first turn plugins on in Paseo's Settings › Plugins: they're off until then, and a plugin installed while they're off stays disabled, whatever `paseo plugin enable` says. Then run:

```sh
paseo plugin install github:thisisraff/paseo-multitrack
```

The CLI prints a notice about trusting the plugin, then Paseo runs `npm ci --omit=dev --ignore-scripts` in it to install its runtime dependencies. Check it reached `running` with `paseo plugin ls`. Multitrack then shows in Paseo's sidebar. `paseo plugin update multitrack` upgrades it.

## Pick a provider

The first time you open **Multitrack** in Paseo's sidebar, Multitrack asks which provider its agents start on, and in which permission mode.

![Provider setup: pick a provider and a permission mode](media/provider-setup.png)

Steps run unattended, so the mode matters: in a mode that asks for permission, an agent that wants to run a command waits for you under Needs you. The provider's own default is used unless you pick one. You can change both later, and each provider's model and effort, on Multitrack's settings screen (the gear on the board).

## Your first task

Click **New task**, say what you want done, and pick a track and a project. A short description is fine. Tick **Start … now** to start the first step straight away; otherwise the task waits in Backlog.

![New task: a title, a description, a track, a project, and the models its agents run on](media/new-task.png)

The track decides the steps:

| Track | Steps | For |
|---|---|---|
| Feature | Define → Plan → Build → Run tests → Review → QA → Tests & QA → Deploy | A feature: the first steps turn a short card into a definition and a plan you approve. |
| Quick fix | Build → Review → QA → Tests & QA → Deploy | A small change you can describe in a line or two. |
| Research | Research → Decide | A question to investigate and decide on. No code changes. |

Feature also shows a script step and a check: **Run tests** runs the project's test command after Build, and **Merges cleanly** checks the branch doesn't conflict with its base before Tests & QA ([Tracks](tracks.md#features-run-tests-and-merges-cleanly)).

A Bug fix track (Diagnose → Fix → Review → QA → Tests & QA → Deploy, which diagnoses a bug before fixing it) is a template: add it with **New track** in the track editor. So is Spike (Explore → Decide), which explores whether an idea is feasible and hands you a prototype and a report.

A Quick fix task goes through:

1. **Build**: an agent makes the change in a fresh worktree, commits, pushes the branch and opens a draft PR.
2. **Review**: an agent reviews the PR in rounds, fixes what it finds, comments on the PR and marks it ready.
3. **QA**: if the project defines a `qa` command ([Set up a project](#set-up-a-project)), an agent records a short video of the changed flow; otherwise it's skipped.
4. **Tests & QA**: your step. Try the change, then **Merge PR**, or **Request changes** to send it back to Build.
5. **Deploy**: if the project defines `prompts.deploy`, an agent says what deploying the change takes; if it defines `commands.deploy`, you run it after confirming the exact command. A project with neither passes straight to Done.
6. **Done**: the workspace is archived and its worktree removed.

Whenever an agent asks a question, gets blocked or finishes a step you approve, the task shows under Needs you.

Each task's workspace row in Paseo's sidebar also shows the task's key, with "Needs you" or "Failed" when it waits on you. Hide these badges with **Task** in the sidebar's Show menu.

## The board

Each track lists its tasks with the step they're at. A task whose agent is working shows it; one that waits for you is also listed under **Needs you** at the top, with what it waits for. Click a task to open it: the agent's latest report, the PR and its checks, the definition, attachments and the timeline, and **Open** to read or join the agent's session.

![The board, with a task open: QA's recording of the change, and the button that merges its PR](../assets/task.png)

An agent that needs to know something asks, with the options it sees and the one it recommends:

![An agent's questions on the task page, each with a recommended answer](media/question.png)

When a step is yours, the task page has its buttons: answer a question, approve a plan, **Merge PR**, **Request changes** (with your feedback, back to the build step), or **Done with …** to move on.

Deploy shows the exact command and where it runs, and runs it only once you confirm:

![Deploy: the command, where it runs and its time limit, waiting for your confirmation](../assets/deploy.png)

At Done the task keeps its report, its recording and a snapshot of what was delivered, and its workspace is archived and its worktree removed:

![A task at Done: delivered, with its snapshot and the workspace archived](media/done.png)

## Set up a project

The built-in steps work on any git repository that is a Paseo project. To tell them how your project runs its checks, starts its app or deploys, commit a `.paseo/multitrack.yaml` in the repo:

```yaml
commands:
  test: npm test
  lint: npm run lint
  qa:                                                     # lets the QA step record a video of the change
    command: npm install && npm run dev -- --port {port}
    url: http://127.0.0.1:{port}/
  deploy: git pull --ff-only && ./scripts/deploy.sh       # Deploy runs it in the main checkout, after you confirm it
```

Every line is optional. Multitrack's settings screen shows what each project's file says and has a sample to copy. The whole format: [The project file](project-file.md).

## Make the tracks yours

The three tracks are a starting point. A track is a list of steps, and every step is one of three things: an **agent** with a prompt, a **script** (a shell command, passed or failed by its exit code), or a step **you** do. Around those you set the rest: whether a step waits for your approval, where a failure sends the task, which provider and model an agent runs on, and which checks run before a step starts.

**Edit tracks** on the board opens the track editor. Select a step to change it.

![The track editor: a track's steps and the routes between them](../assets/track-editor.png)

A few changes to try, each a minute's work:

- **Use a second model as the reviewer.** Select Review and, under **Agent**, pick another provider than the one Build runs on. Its model, mode and effort show once a provider is picked.
- **Skip the planning.** Use Quick fix, which starts at Build. Or, in Feature, set Plan's **Exit** to Automatic, so the build starts without your approval.
- **Add a gate of your own.** Press **+** between two steps, name the new step, and set **Step** to Script with a command: your type checker, a security scan, anything that exits non-zero when it fails. Under **Routes**, send its issues back to Build, and a failing run returns to the agent with the command's output.
- **Check something before a step.** Select a step and **+ Add hook**: a command or an agent that runs each time a task enters the step, before its own work. If it fails, the task waits for you with its report.
- **Review by hand.** Set Review's **Step** to "You (a human step)". The task then waits for you there, and its **Request changes** setting says which step gets your feedback.
- **Start from nothing.** **+ New track** offers a template, a copy of one of your tracks, or a blank track. A blank one with two steps, an agent that drafts and a step where you approve, is already a working track for documentation or release notes.
- **Bring back Bug fix.** **+ New track**, From a template, Bug fix: it diagnoses a bug and waits for your approval before it fixes anything.

A step marked **Optional** is skipped in a project that lacks the command it uses, so one track can serve projects that are set up differently. Prompts you haven't changed keep following the plugin's updates, and **Reset to template** takes a changed one back.

The editor writes plain YAML files, which you can also edit by hand. What a step can run, and how QA and Deploy work: [Tracks](tracks.md).

## When something goes wrong

- **The board says "This plugin surface is unavailable."** Check that the plugin reached `running` with `paseo plugin ls`, then reload the app.
- **A step waits under Needs you with a permission request.** The agent's mode asks before it acts. Answer it there, or pick a more permissive mode in Multitrack's settings.
- **An agent can't push or open a PR.** Check `gh auth status` on the machine the Paseo daemon runs on.
- **An upgrade went wrong.** Multitrack backs itself up daily and before each schema migration; its error screen gives the restore command.
