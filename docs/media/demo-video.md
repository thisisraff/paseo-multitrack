# The demo video: brief and shot list

This file is the brief for recording `assets/demo.mp4`. To change the video, edit this file and commit it, then ask a session to follow it again. A change to a caption, a duration or the order of cuts needs only a new edit of the saved footage. A change to the cast, the clicks or what a task does needs a new recording.

## What the video is for

- **Viewer:** a developer who already runs coding agents and has never seen Multitrack or Paseo.
- **What they should believe afterwards:** "I can leave my agents working and come back to one board that shows where every task is and what needs me, because each one follows steps I defined."
- **Where it's shown:** the Paseo plugin directory (`assets/demo.mp4`, in `paseo-plugin.json`'s `media`), the README as `docs/media/demo.gif`, which links to it, and Discord.
- **Format:** one MP4, about 90 seconds, 1440×900, dark theme, silent, captions burned in, under 10 MB. The GIF is the whole video, at 4 MB or less.

## Rules

- Every frame shows only the sample project. No path under a home or temp folder, no machine or account name, no real task, never the live Paseo. `/Users/Shared/tunebox` is allowed.
- The agents are real. Nothing is mocked, and a caption only claims what its footage shows.
- Record the shipped tracks as they are, with one exception: the Feature track's Define and Plan prompts are written out in the track (Setup step 6), so the track editor shows the prompt and not `{prompts.define}`. The words are the shipped ones, so the agents get the same prompt. Save nothing else in the track editor.
- Show prompts on the editor's Write tab. Don't use Preview with a task: it tints every value a placeholder filled, which is most of the text.
- Clicks play in real time. Typing is cut: the text is there after a cut. Agent work is time-lapsed with a corner label giving the real elapsed time, such as "7 min, sped up".
- Captions: sentence case, one line at the bottom centre, readable at half size.

## Setup

1. The sample project is `thisisraff/tunebox-demo`, cloned at `/Users/Shared/tunebox`. Its main checkout must be clean and on `main`, and `origin/main` must have `.paseo/multitrack.yaml` with `test`, `qa` and `deploy` commands, because task worktrees are made from the pushed branch. Close the PRs earlier takes left open.
2. Note `main`'s commit before the take. The take merges a PR into it.
3. Start the app from this checkout, where it won't be stopped by a time limit: `TMPDIR=/Users/Shared/multitrack-demo/t node scripts/qa-app.mjs --port 4610 --project /Users/Shared/tunebox`. `TMPDIR` puts the throwaway Paseo home, and so the task worktrees, outside the temp folder. From inside a Paseo agent session, unset `PASEO_AGENT_ID` and `PASEO_AGENT_CWD` first.
4. Drive http://127.0.0.1:4610/ with Playwright in a fresh browser profile, 1440×900, dark colour scheme, recording video for the whole take. A fresh profile keeps an earlier daemon's host name out of the sidebar. Playwright's recording has no pointer, so draw one on the page.
5. In provider setup, pick Claude and Auto mode: it doesn't ask, so no permission request appears.
6. Before creating any task, write out the Feature track's prompts, off camera. Open **Edit tracks**, pick Feature, and replace Define's prompt with the text of `server/library/define.md` and Plan's with `server/library/plan.md`. In both, put the three lines of `server/library/header.md` where `{prompts.header}` is, and leave `{task.key}`, `{task.title}` and `{task.description}` as written. Save. This writes one track file in the throwaway home.
7. Write the time of every click to a log beside the footage, so the edit can find each beat.
8. Keep the raw footage, the log and the edit script in `/Users/Shared/multitrack-demo/`, not in the repo. The first take's `driver.mjs`, `captions.mjs` and `edit.sh` are there to reuse.
9. Captions and corner labels are transparent PNGs laid over the footage with ffmpeg's `overlay` filter. Homebrew's `ffmpeg` has no text drawing, and Playwright's bundled one can't edit.

One take is about 15 minutes of agent time: the first pass takes about 7 minutes and the second about 3.

## Cast

| Task | Track | Role |
| --- | --- | --- |
| Sort a playlist's tracks by artist or title | Feature | Followed through every beat |
| Show a playlist's total duration | Quick fix | Background, never opened |
| Should playlists be saved to disk or SQLite? | Research | Background, never opened |

The Sort task's description: "On a playlist, let me sort its tracks by title or by artist." It leaves open whether the order is kept after a reload, so Define has something to ask.

The Request changes text: "Show which column is sorted, and the direction."

The background tasks are quick: Research waits for approval after about 3 minutes and Quick fix reaches Tests & QA after about 4. From beat 4 on, both sit under Needs you. Leave them there.

## Shot list

Seconds are targets.

| # | Beat | Sec | On screen | Caption | How it's produced |
| --- | --- | --- | --- | --- | --- |
| 1 | Opening board | 3 | The board with the Quick fix and Research rows, both tasks working, and "+ Feature" under Other tracks | Multitrack: one board for your coding agents. | Create both background tasks with Start now ticked, off camera, and film within a minute. The board has no row for a track without a task, so there's no Feature row yet. No click. |
| 2 | New task | 6 | The New task form filled in, Feature selected, Start now ticked | Every task follows a track. | Cut to the filled form, then click to create. |
| 3 | Track editor | 8 | Feature's steps in a row with the arcs back to Build; Define's prompt, then Plan's prompt and its panel showing it moves on by approval | Your workflow, written down. | Right after creating the task: click **Edit track** on the Feature row, hold two seconds on Define, click the **Plan** step, hold three seconds, click **Tasks** to go back. Stay on the Editor tab and on Write. |
| 4 | Question | 9 | The Sort task under Needs you as a Question; the question and its options | It asks before it guesses. | Define. Click **Answer**, pick an option for each question, click **Send reply**. Cut between the questions. Define then asks a round of assumption checks: answer it with **Use recommended** and leave it out of the cut. |
| 5 | Plan approval | 8 | The Approval row, then the plan's heading and first lines held for three seconds | Nothing is built until you approve the plan. | Plan. Click **Review** on the row, then **Approve**. |
| 6 | First pass | 8 | The task's marker moving along the Feature row, with the sped-up label | Build, tests, review, QA: each step in order. | Build, Run tests, Review, QA. No click. Leave the board on screen with no task open. |
| 7 | Back on the board | 4 | The whole board: the Sort task under Needs you at Tests & QA, with the other two | Come back to what needs you. | Film as soon as the task reaches Tests & QA, so the ages in the sidebar match the label. No click. |
| 8 | Request changes | 12 | QA's recording playing for four seconds, the feedback box, the task back at Build | Not right? Send it back. | Tests & QA. Click **Review** on the row, play the recording, click **Request changes…**. Off camera, fill the text and turn **Skip Review** off (it's on by default). Cut to the filled box, then click **Send to Build**. |
| 9 | Second pass | 4 | The same four steps again, with the sped-up label | Same steps, every time. | No click. |
| 10 | Merge | 9 | The second recording playing, then the merge | It ships when you say so. | Tests & QA. Click **Review**, play three seconds, click **Merge PR**, confirm with **Merge**. |
| 11 | Deploy | 10 | The Run Deploy panel with the exact command and where it runs, then the panel reading "PR merged: finish Deploy" | (the same caption, held) | Deploy. Click **Run Deploy…**, confirm with **Run Deploy**, hold until the panel changes, then click **Done with Deploy**. |
| 12 | Closing board | 4 | Three rows: Feature at Done, the other two wherever they stopped | A track for each kind of work. | Turn on **Show done** during the cut: the board hides Done tasks from their rows otherwise. |
| 13 | Sign-off | 3 | The same frame | Multitrack. Keep every agent on track. (second line, smaller: github.com/thisisraff/paseo-multitrack) | Caption swap only. |

## Before calling a take good

- Export one frame per beat and look at each one for a path under a home or temp folder, and a machine or account name. The plan (beat 5) and QA's report (beats 8 and 10) are agent-written text and the likeliest place.
- Check that Run tests ran and wasn't skipped, and that the second QA recording visibly differs from the first. The task panel plays recordings small, so compare the two recording files themselves.
- Check that no cut ends on a frame of a later board: a cut that ends on a click to **Tasks** stops before the board comes back.
- Check the MP4 is under 10 MB and the GIF is 4 MB or less.

## Stop and ask the developer

- Before installing anything on the machine.
- Before pushing to `tunebox-demo`, apart from what the tasks' own agents push and the one PR the take merges.
- Before resetting or force-pushing `tunebox-demo`'s `main` for another take.
- When a beat can't be filmed as written: Define asks nothing, a step fails, or a task loops back by itself more than once.

## What to hand back

`assets/demo.mp4` replaced and uncommitted, the per-beat frames, the real elapsed time of each step, and every place the take differs from this brief. Leave `README.md` and `docs/media/README.md` alone: they change in the PR once the video is accepted.

## README text

> One Feature task on a sample project, from the board. Define's agent asks a question, Plan waits for your approval, then Build, Run tests, Review and QA run in order. You watch QA's recording, send the task back once with Request changes, then merge the PR and confirm the deploy command. Tasks on the Quick fix and Research tracks move alongside it.

This is the paragraph under "See it work" in `README.md`; change both together. Under it the README shows `docs/media/demo.gif`, linked to `assets/demo.mp4`.

## The GIF

The GIF is the whole video at 900 pixels wide, 8 frames a second and 64 colours, which keeps the first take at 3.4 MB. Make it again after every new edit:

```sh
ffmpeg -y -i assets/demo.mp4 -vf "fps=8,scale=900:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" docs/media/demo.gif
```

If it comes out over 4 MB, lower the frame rate before the width: the captions need the pixels.
