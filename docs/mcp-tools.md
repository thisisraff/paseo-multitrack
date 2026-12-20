# Multitrack's MCP tools

Multitrack attaches an MCP server named `multitrack` to every agent session Paseo starts on the host, and preapproves its tools. This is the reference for contributors and for anyone writing step prompts or track files. The tool descriptions agents read are in `server/mcp.ts`; `test/mcp-tools-doc.test.ts` checks that every tool and input field listed here exists, and that none is missing.

## Who gets which tools

The attachment URL carries a scope, fixed when the agent is created:

- **`task` scope**, for agents in a tracked task's workspace (step agents, hook agents, Done agent actions, and sessions you start there by hand): every tool below.
- **`session` scope**, for every other agent: all but `report_outcome` and `attach_file`.

A tool list can't change once an agent exists, so a task workspace can't tell an ad-hoc session from a step agent at `tools/list`. Who may do what is decided when the agent calls.

## How a call is identified

1. **The caller token.** When Paseo creates an agent with the tracker attached, Multitrack adds a fresh `caller` parameter to its MCP URL and puts the same token in the agent's environment; the session-open hook binds it to the agent's id. A call whose URL carries a bound token is that agent's, whatever else it sends.
2. **The `x-agent-id` header**, filled from `PASEO_AGENT_ID` by providers that expand environment variables in headers (Claude). It only names a session that has no bound token, so one agent can't act as another. Codex sends it unexpanded, which counts as no id.

A call with neither can read (`get_task`, `list_tasks`, `list_needs_you`) but changes nothing.

Who the caller is matters for filing and starting work:

- A **driven session** (CONTEXT.md) is one you started yourself: an ad-hoc session in a task's workspace, a session outside any task, or the agent of a schedule or heartbeat you set up.
- A **step or hook agent**, an agent carrying the tracker's `multitrack.task` label, and a subagent whose parent chain leads to one of those, run **unattended**.
- A subagent whose parent chain leads to a driven session can file but not start work.
- A **bot chat**, a driven session of the paseo-bots plugin, can also close research (`close_research`).

Every refused call is logged in the plugin log with the agent id, the tool name and the error. Arguments are never logged.

## `create_task`

Files a task in Backlog, in the caller's project, with the caller (and its task, if it has one) as the task's origin. Agents should call it only when the developer asks, or approves their suggestion to file one.

- `title`: required, at most 120 characters.
- `description`: required; it has to stand on its own, since the new task's agents won't see the conversation.
- `track`: a track id or name, matched in any case as `list_tasks` matches it. Defaults to `feature`, or the first track once Feature is deleted.
- `project`: a project root path or name. Defaults to the caller's task's project, or the Paseo project containing its workspace.
- `start`: a boolean. `true` also starts the track's first step, as Create and start does. Only a driven session may start work; a subagent's task is filed in Backlog, and the reply says why.
- `prompt`: added to the first step's prompt. Only with `start: true`.
- `pr`: the number of an open PR in the project's repository for the task to adopt: the task works on that PR's branch.
- `distinct`: `true` only when re-sending, from an unattended agent, a suggestion the reply held as a possible repeat that isn't the same work. A filed task has no repeat check, so it changes nothing there.

**What it changes.** A new task on the board, with a "Created from" or "Spun off" event on each side. From an unattended agent it files nothing: the title, description and track become a suggested follow-up on that agent's task at once, through the same repeat check as a report's `suggestions`, with a timeline event on that task.

**What it refuses**, filing nothing:

- a missing title or description, or a title over 120 characters;
- an unknown track or project;
- `prompt` without `start: true`, or a `start` that isn't a boolean;
- a `pr` that isn't a positive whole number, can't be adopted (a draft, from a fork, not open), is held by another task not in Done, or is on a track that works in the main checkout;
- a track that merges PRs on its own without `pr`, or a `pr` whose author isn't on that track's author list;
- from an unattended agent, `start` or `pr`, since a suggestion carries neither, or a `project` other than its task's, since the suggestion goes on that task;
- from a subagent whose parent Paseo can't describe;
- a call with no caller identity.

## `get_task`

Looks a task up and returns its card: title, track, step and status, project, origin, archived date, PR, its definition with its **definition version**, its latest report (questions included) and its suggested follow-ups in every state.

- `task`: required. A task key (`FEAT-12`), a number (`12`, `#12`) or a task id. Task numbers are shared by every track, so the number decides: `BUG-12` finds `FEAT-12`, and the reply says so.

**What it changes.** Nothing. It needs no caller identity.

**What it refuses.** Something that isn't a task key, and a key no task has.

## `list_tasks`

Lists the board's tasks, newest-updated first, one short line each (key, title, track and step, PR, created and updated), with no definitions. A Done task a bot closed with `close_research` ends with "closed by <bot>: <outcome>".

- `project`: a project root path or name, or `all`. Defaults to the caller's project; when that can't be told, every project is listed and the reply says so.
- `step`: a step id or name on any track, `all` to include Done, or `archived` for archived tasks only. Default: every unarchived task not in Done.
- `track`: a track id or name.
- `text`: every word must appear in the title, key or definition. A task reference (`FEAT-12`, `#12`) finds that task.
- `limit`: default 50, at most 200.

**What it changes.** Nothing. Without a caller identity it only can't pick the default project.

**What it refuses.** An unknown step, track or project, a `limit` that isn't a number, and a `column` argument (the parameter is `step` now).

## `list_needs_you`

Lists the tasks waiting on the developer, as the board's Needs you shows them (the same filter as the sidebar's `needs-you.list`), newest first, one short line each: key, title, track and step, the Needs you label (Approval, Question, Tests & QA, Failed…), how long it has waited, the number of pending questions, and the PR. Archived tasks never show.

- `project`: a project root path or name, or `all`. Defaults to the caller's project; when that can't be told, every project is listed and the reply says so.
- `include_parked`: also list parked tasks, marked parked. Default false.

**What it changes.** Nothing. Without a caller identity it only can't pick the default project.

**What it refuses.** An unknown project, and an `include_parked` that isn't a boolean.

## `update_task`

Edits a task's card: its title, its description (the whole definition, as markdown), or both. Every edit is a new version in the card's History, attributed to the agent, and linked to its session on the timeline. A task's attachment paths in the description are written back as `attachment:` references.

- `task`: the task key. Only a tracked task's own agent may leave it out, to edit its own task.
- `title`: at most 120 characters.
- `description`: the whole definition, with the change merged into the current text.
- `version`: the definition version the description was written on top of, from `get_task`, the line under the definition in a step prompt, or the reply to the agent's last edit. Required with `description`.

**What it changes.** The card, as a new version. The reply names the new version.

**What it refuses**, writing nothing:

- neither a title nor a description;
- a title over 120 characters;
- a blank description;
- a description without `version`, or with a version older than the card's: the agent re-reads the card with `get_task`, merges its change in and sends the current version. Title edits, Restore and attachment renames make versions too.
- a Done task (its card is the record of what was delivered) or an archived one;
- a call with no caller identity.

Agents may edit another task's card only when the developer asks; nothing in code enforces that.

## `archive_task`

Archives a task: it leaves the board, keeping its card, history, attachments and number, and its workspace and sessions stay as they are. Only the developer can unarchive or delete a task.

- `task`: required, the task key.

**What it changes.** The task's archived state, with a timeline event linked to the agent. A task already archived is left alone, and the reply says so.

**What it refuses.** A task with a session working or a deploy running, and a call with no caller identity.

## `start_task`

Starts a Backlog task's first step, as Start on the board does, with "Started by “<session>” at your request" on its timeline. It doesn't change the task's origin.

- `task`: required, the task key.
- `prompt`: added to the first step's prompt.

**What it changes.** The task moves into its first step and that step's agent starts. A start that fails after the move leaves the task there, and the reply says why.

**What it refuses**, changing nothing: a caller that isn't a driven session (step and hook agents, subagents, and a session Paseo can't describe), a task past Backlog or archived, a track whose first step has no agent, and a call with no caller identity.

## `close_research`

Closes a finished Research or Spike task: finishes its Decide step, as Done with Decide does, with "Closed by <bot>: <outcome>" on its timeline, linked to the bot's chat. Suggested follow-ups stay open, and the reply lists them. The developer undoes it by moving the task back to Decide.

- `task`: required, the task key.
- `outcome`: required. What was decided, on one line of at most 200 characters.
- `handed_over`: `true` only when the developer handed over that card. The timeline then says "(handed over by you)"; nothing in code can check it.

**Who may call it.** Only a bot's own chat: a driven session with the paseo-bots label `paseo-bots.bot`. Without `handed_over`, the bot that opened the task (from any of its chats), or the project's Lead when a bot opened it. A task from the New Task form or a filed suggestion, or whose opener can't be read, is the developer's. With `handed_over: true`, any bot.

**Turning it on.** It's off until a project has a Lead. Add one by hand to `host-settings.json` in Multitrack's data folder, as the project's root path and the bot's id; it applies from the next call:

```json
{ "leads": { "/Users/me/app": "bot-abc123" } }
```

**What it changes.** The task moves to Done and Done's actions run, with their usual holds for uncommitted or unpushed work.

**What it refuses**, changing nothing:

- a project with no Lead, and a caller who may not close that task: step and hook agents, subagents, ordinary sessions, and a session Paseo can't describe;
- a track other than Research or Spike, a step other than Decide, or a Decide whose next step isn't Done;
- an archived task, one with a session working or hooks unfinished, or one whose PR is open (draft included);
- a parked task, unless it was handed over;
- an outcome that is blank, has more than one line or is over 200 characters;
- a call with no caller identity.

## `report_outcome`

Reports how the tracked task's current step went. It's acted on when the agent's turn ends: `done` moves the task on, and `question`, `blocked` and `issues` leave it for the developer. A second report in the same turn replaces the first.

- `kind`: required. `done`, `issues`, `question` or `blocked`.
- `message`: the result (the next step reads only this and the card), the reason, or a question's intro. Needed, except with kind `question` and its questions, or to re-send the turn's report of the same kind with only a held suggestion: then it's left out, and the report keeps its message and questions.
- `questions`: only with kind `question`, at most 10. An empty list is accepted with any kind.
- `questions[].text`: required, markdown. A number the agent puts in front is dropped, since every surface numbers the list.
- `questions[].recommended`: a free-text recommended answer, only for a question without options.
- `questions[].options`: the choices.
- `questions[].options[].label`: required; two options of a question can't share a label, compared trimmed and in any case.
- `questions[].options[].description`: one line.
- `questions[].options[].recommended`: `true` on the one recommended option.
- `suggestions`: suggested follow-ups, work outside the task's scope, with any kind; at most 5.
- `suggestions[].title`: required, at most 120 characters.
- `suggestions[].description`: required; it has to stand on its own.
- `suggestions[].track`: a track id or name, stored as the id. Defaults to the default track.
- `suggestions[].distinct`: `true` only when re-sending a suggestion the reply held as a possible repeat that isn't the same work.

**What it changes.** The agent's report, the task's outcome history (for a step agent) and a timeline event, plus each new suggestion. A suggestion whose title overlaps an earlier one of the task by 75% or more is a repeat and is skipped, even marked distinct; one between 40% and 75% is a possible repeat, held and named in the reply for the agent to re-send marked `distinct: true`. The reply lists the task's suggestions.

**What it refuses**, recording nothing:

- an unknown kind;
- a non-empty `questions` list with a kind other than `question`;
- a list it can't show or file: too many items, an item without text or title, an option that isn't an object, two flagged options, a free `recommended` beside options, duplicate labels, an unknown track, a blank suggestion description;
- a blank message, except as above; a re-send with a different kind is a new report and needs its own message;
- a session that isn't linked to a tracked task, and a call with no caller identity.

## `attach_file`

Copies a file from the task's workspace into the task's attachments, so the developer can open it from the task, and returns its `attachment:` reference for the report.

- `path`: required. Relative to the workspace, or absolute inside it.
- `name`: the attachment's name; keep the extension. A taken name gets " (2)".

**What it changes.** A new attachment, with a timeline event naming the agent. It doesn't change the definition.

**What it refuses.** A file outside the workspace or over 25 MB, a task with no workspace yet, a session that isn't linked to a tracked task, and a call with no caller identity.

## The `[[outcome: …]]` marker

An agent that can't call `report_outcome` (no caller identity, or no tools) ends its final message with a line `[[outcome: <kind>]]` followed by the message, with nothing after it. The step prompts' footer says so. When the turn ends without a report, Multitrack reads the last marker in the agent's last message: the kind from the marker, and the message from the text after it, or the text before it when nothing follows. Markdown-escaped brackets (`\[\[outcome: done\]\]`) work too. A marker carries no questions or suggestions, so an agent using it lists suggested follow-ups in the message instead.
