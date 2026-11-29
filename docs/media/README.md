# Screenshots and demo video

The images in the README and the guides. The ones the plugin's directory listing shows (`board.png`, `track-editor.png`, `task.png`, `deploy.png`, `demo.mp4`, the `media` of `paseo-plugin.json`) live in `assets/`, because they ship in the package; the rest are here. They show Multitrack running real agents on a small sample repo, in the QA app's throwaway Paseo daemon, so nothing here comes from a live board.

To retake them:

1. Clone the sample project, "tunebox" (a playlist service with one web page, `thisisraff/tunebox-demo` on GitHub), to a path that is neither under your home nor a temp folder, such as `/Users/Shared/tunebox`: the Deploy still shows the folder the command runs in, and a symlinked path like `/tmp` lists the project twice. It needs a GitHub remote and a `.paseo/multitrack.yaml` with `qa` and `deploy` commands; its deploy command only runs the tests and prints what it would release.
2. `node scripts/qa-app.mjs --port 4610 --project path/to/that/repo` starts Paseo's web app on an empty board with that repo as its project. Run it where it isn't stopped after a time limit: stopping it loses the board.
3. Open http://127.0.0.1:4610/, click Multitrack, pick a provider, and create tasks with **Start … now** ticked. The agents are real: they use your provider account and take a few minutes a step. In a mode that asks for permission, they wait under Needs you for most commands and edits.
4. Capture at 1440×900, dark theme, 2× scale for stills. `assets/demo.mp4` is recorded and edited as [demo-video.md](demo-video.md) says, and `demo.gif` is made from it with the command there.

A Quick fix task takes about seven minutes from Build to Tests & QA. Without a GitHub remote, Build can't open a PR, and a task only gets as far as the steps before it (Define, Plan, Diagnose, Research).

Before each still, check that no frame shows a path under your home or a temp folder (a permission request under Needs you shows the file it edits), and no machine or account name. A browser that opened the app on that port before remembers the old daemon as a second host, and the sidebar then names your machine: clear the site's data first.

To show Deploy without merging the sample repo's PR, move the task from Tests & QA to Deploy with **Move to step…** and **Start the step's work when moving** on; **Done without merging** then takes it to Done.
