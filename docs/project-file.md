# The project file

A project keeps its named commands and prompts in `.paseo/multitrack.yaml`, in its own repo, so git keeps them and nothing the plugin does can delete them. You change them by editing and committing the file. Multitrack's settings screen shows what each project's file says, or why it can't be read, and has a sample to copy.

```yaml
commands:                                               # use them in prompts as {commands.<name>}
  lint: npm run lint
  test: npm test
  qa:                                                   # how to start what the QA step shows: an app, a CLI, a service
    command: npm install && npm run dev -- --port {port}  # run in the task's worktree
    url: http://127.0.0.1:{port}/                         # opened once it answers
    notes: Sign in as demo/demo.                          # optional, for the QA agent
  deploy: git pull --ff-only && /usr/local/bin/my-deploy  # Deploy runs it in the main checkout, after you confirm it
prompts:                                                # use them in prompts as {prompts.<name>}
  deploy: |                                             # Deploy's agent says what deploying the change takes
    Read the diff against the base branch and say what deploying it takes: migrations,
    functions, settings, in what order, and how to roll back. Don't deploy anything.
```

Every section is optional. Command and prompt names are lowercase letters, digits and dashes. A project where merging is shipping defines neither `commands.deploy` nor `prompts.deploy`, and its tasks pass straight through Deploy to Done.

The time limit on Deploy's command is the Deploy hook's `minutes` in the track (15 by default). A file that doesn't parse or validate fails whatever needs a value from it (QA doesn't start, Deploy's hooks fail) rather than skipping it, with the error on the settings screen, and on the board for a project with tasks. Unknown keys are errors.

## Which version counts

Prompts read the commands from the file in the task's worktree, because they run there, and fall back to the main checkout's only when the worktree has no file. Once the task's PR has merged, everything reads the main checkout's file instead: the merged branch no longer moves, so its copy is stale, and a fix to the file on `main` reaches tasks already at Deploy or Done. A follow-up PR from Request changes counts as the branch's own again once the board finds it. An error names the file's path, so you can tell which copy is broken. A worktree file with no `qa` command means no recording, so a branch can remove its own setting. A script that runs in the main checkout (`in: project`, as Deploy's does) only ever reads the main checkout's file, as it sits on disk there: that's where the command runs, and an unmerged branch mustn't change the command that ships it. Multitrack never pulls, so a change merged by a PR applies from the next deploy, once the checkout has it. If your `.gitignore` covers `.paseo/`, the file won't reach worktrees and QA always falls back to the main checkout's. For a repo you can't commit to, use an untracked file in the main checkout and exclude it locally in `.git/info/exclude`.

## Commands and prompts in prompts

Any step or hook prompt can use `{commands.<name>}`: a bare command renders as its line, and an entry with a URL or notes as its command, URL and notes. `{commands.<name>?}` is the same command made optional: it reads "(none set)" when the project names none, and never skips the step; a script can't use it. `{prompts.<name>}` puts the project's text in, with the placeholders inside it filled as the prompt's own are. A name the project file doesn't define comes from your library, then the shipped library ([the prompt library](tracks.md#the-prompt-library)), so a project prompt named like a library prompt (`review`, `qa`, `build`, `header`…) replaces it for this project: a built-in step whose prompt is that library prompt runs the project's text instead. And a project prompt can use library prompts too. `{port}` becomes one free port for the session, the same in every command and URL, so two tasks can record side by side. Put setup such as installing dependencies in the command. A step whose prompt needs a command or prompt the project doesn't define doesn't start, and says which; one marked `optional: true` is skipped instead. Every prompt can also use `{round}` and `{feedback}` (the step's round on the task, and your newest Request changes feedback since it last ran).

Hooks, script steps and the QA and Deploy steps that use these values: [Tracks](tracks.md).
