# Example: a daily Dependabot intake schedule

The Dependabot template (DESIGN.md decisions 83 and 84) carries one Dependabot PR from CI to a merge, or to you. Something has to file those tasks. This example is a Paseo schedule that does it once a day for one repository: it lists the repo's open Dependabot PRs and files and starts a task for each PR that no live task holds yet. Multitrack refuses a PR that a task outside Done already holds, so running it again files nothing twice.

## Setup

1. In the track editor, choose + New track → From a template → Dependabot, and save it. Saving it is the opt-in: the track merges on its own every bump its Judge risk step finds safe, major updates included. Keep its id `dependabot`, or change `track` in the prompt below.
2. Check that `gh` on the daemon's machine is signed in with access to the repository (`gh auth status`).
3. In Paseo, create a schedule in the repository's project. For example, run it daily at 07:00 with the project's checkout as its workspace, and the prompt below. A schedule's agent is a session you set up, so it may start the tasks it files.
4. Run it once by hand and watch the board: each open Dependabot PR becomes a DEP task, which starts in Wait for CI.

One schedule per repository: copy it for each.

## Prompt

```
You file this repository's open Dependabot pull requests as tasks on Multitrack, and start them. Nothing else: don't review, change or merge anything yourself.

1. In this project's checkout, list the open Dependabot PRs:
   gh pr list --author app/dependabot --state open --json number,title,url --limit 100
2. For each PR, call the multitrack tool create_task with:
   - title: the PR's title (cut to 120 characters);
   - description: the PR's link on its own line, then "Opened by Dependabot. Filed by the daily intake schedule.";
   - track: dependabot;
   - pr: the PR's number;
   - start: true.
3. When create_task refuses a PR because a task already holds it ("… already holds PR #…"), that PR is already being handled: count it as skipped, not as an error. Any other refusal or failure: note the PR and the reason, and go on with the next PR.
4. End with one line per PR: filed and started (with the task key), skipped, or failed (with the reason). If the list was empty, say so.
```
