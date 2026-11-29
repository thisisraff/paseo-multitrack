import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { parseTrack } from "../shared/track-schema.ts";
import { draftOf, type TrackDefinition } from "../shared/track-draft.ts";
import { trackView, type PromptedTrack, type Track, type TrackSource } from "../shared/tracks.ts";
import { findTemplate, STARTING_SET, TEMPLATES, templateHooks, templatePrompts } from "./templates.ts";
import { errorMessage } from "../shared/errors.ts";

export interface TrackFileError {
  file: string;
  error: string;
  /** The track id the file names, when it could be read: a new track mustn't take it. */
  id?: string;
}

const README = `# Tracks

Each .yaml file here defines a track (a board). Changes are picked up automatically. The
track editor (Edit tracks on the board) writes these same files and keeps your comments.

The plugin ships templates: feature, bugfix, quick, research, spike and dependabot, track files
written as yours are, in the plugin's server/templates/ folder; copy one to start your own. Each
agent step names a library prompt, e.g. prompt: "{prompts.build}". Multitrack
starts with the built-in tracks Feature, Quick fix and Research; New track adds one from any
template, Bug fix, Spike and Dependabot included. A file whose id matches a template (feature,
bugfix, quick, research, spike, dependabot)
customizes that template's track. What the file leaves out comes from the template: its name,
key, description, workspace, its steps when the file has none, and Done's before hooks when it
lists none. A step with the id of one of the template's agent steps and no prompt of its
own keeps the template's prompt, so plugin improvements to it still reach you; write a prompt
to make it yours. The track editor's Save writes each unedited prompt as the template's
reference, which keeps following it too. To turn such a step
into a step you do yourself, say exit: human. Steps you add without a prompt are human
steps, as in any track. For example, this renames Build and leaves every prompt inherited:

    id: feature
    steps:
      - { id: define, name: Define, exit: auto }
      - { id: plan, name: Plan, exit: approve }
      - { id: build, name: Code it, exit: auto }
      - { id: review, name: Review, exit: auto, routes: { issues: build } }
      - { id: test, name: Test, exit: human, changes: build }

A track with another id can be based on a template too, by naming it: template: feature.
Its agent steps inherit the template's prompts in the same way, but nothing else comes
from the template, so the file has its own name, settings and steps. Several tracks can be
based on the same template. A file naming a template this plugin no longer has doesn't load.
New track in the track editor writes such files.

Any track can be deleted in the track editor, built-in ones included; its tasks move to a
track you pick. Deleting a built-in track removes its file if it has one, and its id goes into
.deleted-tracks.json here, so it doesn't come back on the next start. Remove the id from that
list to bring the built-in back, or add it again with New track from its template. A track
file with that id always wins over the list.

Backlog and Done are added for you. Older files list their steps under columns:, which still
loads; the track editor writes steps: when it saves one, and a file with both keys doesn't load.

Prompts can use {task.key} (the task key, e.g. DOC-12),
{task.title}, {task.description},
{prev.outcome} (what the previous step reported), {outcome.<step id>} (the latest done
report of that step, e.g. {outcome.plan}), {task.base} (the branch the task's worktree
was created from; diff with git diff {task.base}...HEAD) and {task.attachments}. Any other
{task.…}, {prev.…} or {outcome.…} is an error shown on the board, as is {outcome.<id>} of a
step without an agent or a script (it reports no outcome). Other braces, like { done: done }, are text.

When a task reaches Done it gets a snapshot (its branch, head commit, PR and diff stat), then
Done's before hooks run as Done's actions, in order, each waiting for the one before. A track
that doesn't list them archives the workspace: Paseo archives it and its sessions and removes the
worktree; the branch is kept (on a main checkout only the task's sessions are archived). To choose
for yourself, end the steps with a done entry that has a before list, as the docs example below
does. Each entry is a session, with an optional name shown on the timeline and the card:

- agent: <name> with a prompt runs an agent in the task's workspace. Its prompt is checked and
  rendered like any hook's, so it can quote {outcome.<step id>}; it isn't a
  step, so other prompts can't quote it.
- script: <command> runs a shell command in the task's worktree (on a main checkout, the
  checkout), with the MULTITRACK_* variables and a time limit (minutes: 1 to 240,
  default 15). It runs unattended. The command comes from this file, but a {commands.<name>} in
  it is read from the project file in the task's worktree, which the task's agents can change.
- builtin: archive-workspace archives the workspace, as the default does.
- builtin: archive-sessions archives the task's sessions and keeps the worktree.
- builtin: delete-branch deletes the task's branch (local: and remote:, both default true) once
  its PR has merged and the branch is still at the PR's head. Otherwise it leaves a note.

Leave both archive built-ins out to keep everything; before: [] means the snapshot only. Done's
hooks never create a workspace: with none, an agent or a script is skipped with a note. The list
stops at the first session that doesn't finish: an archive held because it would lose work
(uncommitted or unpushed changes, a running session), a script that exits non-zero or times out,
an agent that reports a question, blocked or issues. The card then offers Retry, Skip, Clean up
anyway or Open session, and "Run remaining actions" carries on.

Order matters: agents and scripts need the worktree, so they come before archive-workspace;
delete-branch comes after it, because git won't delete a branch a worktree has checked out. A
main-checkout track can't use archive-workspace or delete-branch, and its agents and scripts come
before archive-sessions. Built-ins run only in Done's before, and Done has no after hooks.

An agent step, an agent in a before list (QA included) and a Done agent can choose the agent
it starts with: provider: (a Paseo provider id; the settings screen and the track editor offer
the ones Paseo has available), then model: (a bare model id), mode: and effort:,
each optional, but a model, mode or effort only with a provider. A task's Models section can
override a step's for that task (its All steps and per-step settings); whatever a hook or Done
agent leaves out comes from the task's All steps. Whatever is still unset comes from the session
defaults in the plugin's settings, then from Paseo. A step that continues
another keeps that session's agent, so it can't set them. A value Paseo no longer offers is
skipped when the agent starts, with a note on the task. In a file based on a template, an agent
in a before list without a prompt keeps the template's prompt of the same name; one the template
doesn't have is left out, with a warning.

The description is markdown. Its attachment references (attachment:name) become the files'
absolute paths in prompts. {task.attachments} lists the attached files, one "- name: path" per
line; when a prompt doesn't use it and the task has attachments, the list is added at the end.

    id: docs
    name: Docs change
    description: Draft, revise, proofread.
    key: DOC                   # optional prefix of task keys (DOC-12); default: the id in capitals
    workspace: worktree        # or: main (no worktree; for tasks that don't change code)
    steps:
      - id: draft
        name: Draft
        exit: approve          # auto | approve | human
        prompt: |
          Draft this documentation change. Don't commit yet.

          # {task.key} {task.title}

          {task.description}
      - id: revise
        name: Revise
        exit: auto
        continues: draft       # keep working in the Draft session
        prompt: "Apply the approved draft and commit it. Draft: {outcome.draft}"
      - id: proofread
        name: Proofread
        exit: auto
        routes: { done: done, issues: revise }
        prompt: "Proofread the change for {task.title}. Report issues or done."
      - id: check
        name: Check
        exit: human            # a step you do yourself: "Done with Check" moves the task on
        changes: revise        # Request changes from Check sends your feedback to the Revise session
        before:                # sessions started each time a task enters Check (see below)
          - agent: Spellcheck
            prompt: "Spellcheck the change for {task.title}, round {round}. Feedback: {feedback}"
      - id: publish
        name: Publish
        exit: human
        optional: true         # skipped when the project defines neither value below (see below)
        changes: revise
        before:
          - agent: Publish plan
            prompt: "{prompts.publish}"
            optional: true
          - script: "{commands.publish}"
            name: Publish
            optional: true
            confirm: true      # waits for your click, showing the exact command
            in: project        # runs in the project's main checkout
      - id: done               # optional: Done's before hooks run as its actions (see above)
        before:
          - agent: Retro
            prompt: |
              Write a retro for {task.key} {task.title}. The draft was:

              {outcome.draft}
          - script: npm run changelog
            name: Changelog
            minutes: 15
          - builtin: archive-workspace
          - builtin: delete-branch
            local: true
            remote: true

A human step (no prompt) can name a changes step with changes: <step id>. It must be
a step with a prompt. Request changes then sends your feedback to the session that last ran
that step, and moves the task there. "Skip <step>" (ticked by default) skips only that step, the first
one after the changes step that isn't a script step (script steps on the way, such as
Feature's Run tests, still run): the run's done goes on to the skipped step's own done target (QA in Feature, which records a new
video, then Tests & QA), or straight back when that's the human step. Untick it to let the changes
step's own route apply. While the task's PR is
open, a human step also offers "Merge PR" once its hooks have finished: it merges the PR on
GitHub, after an "Are you sure?", and then moves the task on as "Done with" does. Request changes
still works after the PR has merged: the agent then opens a follow-up PR.

A track with merges: true merges PRs on its own, with nobody looking: it may have merge steps
(merge: true, with a done and an issues route), where Multitrack merges the task's PR once it's
open, not a draft, mergeable, has a passed check and no failed run, is the PR and base the task
was created for, and its head is the commit the steps before judged; a task moved there by hand,
or moved or started by hand anywhere since it last left a merge step or started afresh in the
track's first step, waits for Run Merge instead. Otherwise the task follows its issues route with the reason. Such a
track's tasks come only from PRs, and a PR closed without merging ends its task.
merges: { authors: [app/dependabot] } merges only those authors' PRs. The Dependabot template
merges Dependabot's PRs this way; the Spike template explores an idea with a prototype, then
hands you the decision.

An outcome other than done routed back to an earlier step with a prompt sends the task back,
as Proofread's issues → Revise above and Review's issues → Build in Feature do: the session that
last ran that step continues with the report as its instructions (a fresh agent gets the
step's prompt with the report added), and the timeline says "Sent back from <step>". Routed
to a later step, the outcome starts that step as usual.

A human step can only route done.

A step with script: <command> instead of a prompt is a script step: its own work is that
command, with minutes: (1 to 240, default 15) and optional: true as for a script hook. When a task
enters it, its before hooks run, then the command runs unattended in the task's worktree, with the
MULTITRACK_* variables and {commands.<name>} filled in. Exit 0 is done, any other exit code is
issues, and its routes apply as for an agent step; its outcome is the verdict ("npm test failed
(exit 1)") and the output's last lines, which {outcome.<step id>} and {prev.outcome} read and a
send-back gives the earlier step's session. A run that ends without an exit code (timed out,
couldn't start, stopped, interrupted) waits there for you with Retry. Its exit is always auto, and
it takes no prompt, agent settings, continues, changes, confirm or in. For example, tests that
send a failing build back:

    id: ci
    name: CI
    steps:
      - { id: build, name: Build, exit: auto, prompt: "Build {task.title}." }
      - id: tests
        name: Tests
        script: npm test       # or "{commands.test}", the project's test command
        routes: { issues: build }
      - { id: review, name: Review, exit: auto, prompt: "Review it. Tests said: {outcome.tests}" }

A step with optional: true is skipped when its prompt needs a project command or prompt the
project doesn't define: the task goes straight on to its done target with a note, and no agent
runs. A human step with optional: true is skipped the same way when every one of its hooks is
optional and needs a value the project doesn't define. A project file that doesn't read never
skips anything: what needs a value from it fails instead.
Feature, Bug fix and Quick fix have an optional QA step between Review and Tests & QA: its
agent records a video of the changed flow with the project's qa command and writes how-to-test
steps, and its issues (a visibly broken flow) send the task back to Build (Fix in Bug fix).

Feature also has a script step, Run tests, between Build and Review: it runs {commands.test},
sends a failure back to Build, and is skipped with a note when the project has no test command.
Feature's Tests & QA runs a script hook, Merges cleanly, first: it fails only when the task's
branch conflicts with a fresh fetch of its base branch from origin, listing the conflicted files
for Request changes; a branch that's only behind passes, and so does one it can't check. A
customized feature.yaml whose Tests & QA lists no before inherits it: add before: [] to that
step to keep it out. A file that lists its own steps doesn't get Run tests.

Every prompt can use {commands.<name>}, a command the project's .paseo/multitrack.yaml names
under commands: (a bare command line, or for an app its command, URL and notes, with {port}
filled in), {prompts.<name>}, text it names under prompts: (its own placeholders filled in), else
a library prompt: <name>.md in the prompts/ folder beside this one (your library), else the
plugin's shipped one. A library prompt can place others, up to three levels deep. {round} (1, then one more each time the step runs again) and {feedback} (your
newest Request changes feedback since the step last ran). {commands.<name>?} is an optional
command: it reads "(none set)" when the project names none, and never skips the step; scripts
can't use it.

Feature, Bug fix and Quick fix have Deploy between Tests & QA and Done: an optional human step
with two optional hooks, like Publish above. A "Deploy plan" agent with the project's
{prompts.deploy}, then the project's {commands.deploy}, confirmed by you and run in its main
checkout. A project that defines neither passes straight through to Done. A script with
in: project runs one per project at a time, holds its task in the step until its result is
known, and reads {commands.x} from the main checkout's project file only.

A step can have a before hook: a list of sessions started each time a task enters it, apart
from the step's own work (a manual move without automation starts none). They run in order,
each waiting for the one before, and the step's own work (its agent, or your step) waits for
them all. Each is one of:

- agent: <name> with a prompt (prompt: ...) runs an agent in the task's workspace, created if the
  task has none yet. It can set provider:, model:, mode: and effort: as above.
- script: <command> runs a shell command there, with the MULTITRACK_* variables and a time limit
  (minutes: 1 to 240, default 15). name: is shown on the timeline; the command is the name
  otherwise. confirm: true waits for your click on the exact command; in: project runs it in
  the main checkout, as Deploy's does. A {commands.<name>} in it is that command's line only,
  read from the task's worktree (the main checkout with in: project).

optional: true on either skips it with a note when the project lacks a command or prompt it needs;
otherwise that hook fails and says what to add. A hook fails when its script exits non-zero or
times out, or its agent reports anything but done: the task then waits in the step under Needs
you with Retry and Skip, and the step's own work doesn't start. A step prompt can place
{hooks} to see what this entry's hooks found. What a hook's agent reports never moves the
task: in a human step the ball is the agent's while it works ("Spellcheck agent working"), and
then yours, with its report. Done with, Request changes and a move stop a hook agent that's still
working. In a hook's prompt, {round} and {feedback} count that hook's own sessions in the step.
In a customized track, a built-in step keeps its hooks unless your file gives it before: (before: [] drops them). Backlog has
no hooks. After hooks aren't supported yet, and builtin: runs only in Done's before: elsewhere both
are refused.
`;

/** The built-in tracks you deleted (decision 55), so they don't come back on the next start. */
const DELETED_FILE = ".deleted-tracks.json";

/** Matches no folder's signature, an empty folder's included, so the next look re-reads it. */
const STALE = "\0stale";

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Built-in tracks plus the user's YAML tracks. Files are re-read whenever the directory's
 * contents change, so editing a track never needs a plugin reload.
 */
export class TrackRegistry implements TrackSource<PromptedTrack> {
  /** The tracks folder. */
  readonly dir: string;
  private signature = STALE;
  private tracks: readonly PromptedTrack[] = [];
  /** The template each track is based on, by track id; absent for a track based on none. */
  private basedOn = new Map<string, PromptedTrack>();
  private fileErrors: TrackFileError[] = [];
  /** The file each track id was read from, loaded or not (a broken file's id when it could be read). */
  private files = new Map<string, { file: string; error: string | null }>();

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    // Rewritten when it differs, so existing users see new options.
    const readme = join(dir, "README.md");
    if (readText(readme) !== README) writeFileSync(readme, README);
    this.refresh();
  }

  /** Reads the files again even if their times look unchanged: a rewrite can land in the same millisecond. */
  reload(): void {
    this.signature = STALE;
  }

  list(): readonly PromptedTrack[] {
    this.refresh();
    return this.tracks;
  }

  find(trackId: string): PromptedTrack | undefined {
    return this.list().find((t) => t.id === trackId);
  }

  errors(): TrackFileError[] {
    this.refresh();
    return this.fileErrors;
  }

  /** Every id a track or a track file has, including files that failed to load: a new track can't take one. */
  takenIds(): string[] {
    const ids = new Set(this.list().map((t) => t.id));
    for (const id of this.files.keys()) ids.add(id);
    return [...ids];
  }

  /** The absolute path of the track's file, if it has one. */
  filePath(trackId: string): string | null {
    this.refresh();
    const entry = this.files.get(trackId);
    return entry ? join(this.dir, entry.file) : null;
  }

  /** The text of the track's file, or null when it has none. */
  fileText(trackId: string): string | null {
    const path = this.filePath(trackId);
    return path ? readText(path) : null;
  }

  /**
   * Writes the track's file, unless it changed since `token` (then "conflict", nothing written).
   * A track without a file gets `<id>.yaml`. Atomic: a temporary file, then a rename.
   */
  write(trackId: string, text: string, token: string): "ok" | "conflict" {
    const path = this.filePath(trackId) ?? this.newFilePath(trackId);
    if (trackToken(readText(path)) !== token) return "conflict";
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, path);
    // A rewrite within one mtime tick would look unchanged; read the folder again next time regardless.
    this.signature = STALE;
    return "ok";
  }

  /**
   * Deletes the track's file, unless it changed since `token`. A built-in you deleted and then
   * brought back with a file is no longer deleted, so removing that file leaves the built-in.
   */
  remove(trackId: string, token: string): "ok" | "conflict" {
    const path = this.filePath(trackId);
    if (!path || trackToken(readText(path)) !== token) return "conflict";
    unlinkSync(path);
    const deleted = this.deletedIds().ids;
    if (deleted.includes(trackId)) this.writeDeleted(deleted.filter((id) => id !== trackId));
    this.signature = STALE;
    return "ok";
  }

  /**
   * Deletes the track (decision 55): its file, if it has one, unless that changed since `token`.
   * A built-in track's deletion is remembered, customized or not, so it stays gone after a restart.
   */
  delete(trackId: string, token: string): "ok" | "conflict" {
    const path = this.filePath(trackId);
    if (trackToken(path ? readText(path) : null) !== token) return "conflict";
    if (path) unlinkSync(path);
    if (STARTING_SET.includes(trackId)) {
      const deleted = new Set(this.deletedIds().ids);
      deleted.add(trackId);
      this.writeDeleted([...deleted]);
    }
    this.signature = STALE;
    return "ok";
  }

  private writeDeleted(ids: string[]): void {
    writeFileSync(join(this.dir, DELETED_FILE), `${JSON.stringify({ deleted: ids }, null, 2)}\n`);
  }

  /** The built-in tracks you deleted, as remembered in the tracks folder. */
  private deletedIds(): { ids: string[]; error: string | null } {
    const text = readText(join(this.dir, DELETED_FILE));
    if (text === null) return { ids: [], error: null };
    try {
      const deleted: unknown = (JSON.parse(text) as { deleted?: unknown } | null)?.deleted;
      if (!Array.isArray(deleted) || !deleted.every((id) => typeof id === "string")) throw new Error('expected { "deleted": ["<track id>", …] }');
      return { ids: deleted, error: null };
    } catch (err) {
      return { ids: [], error: `${errorMessage(err)}; no built-in track counts as deleted until it's fixed` };
    }
  }

  /** `<id>.yaml`, or `<id>-2.yaml` and so on when that name belongs to another track's file. */
  private newFilePath(trackId: string): string {
    for (let n = 1; ; n++) {
      const path = join(this.dir, `${n === 1 ? trackId : `${trackId}-${n}`}.yaml`);
      if (!existsSync(path)) return path;
    }
  }

  /** The templates a new track can start from, as tracks.list sends them: without prompts. */
  templates(): Track[] {
    return TEMPLATES.map(trackView);
  }

  /** The template the track is based on, if any: the one place that resolves the link (ADR 0002). */
  templateOf(trackId: string): PromptedTrack | undefined {
    this.refresh();
    return this.basedOn.get(trackId);
  }

  /** What the track editor opens: the track's draft with its prompts, where it comes from, and its file's token. */
  definition(trackId: string): TrackDefinition | null {
    const track = this.find(trackId);
    if (!track) return null;
    const entry = this.files.get(trackId);
    const text = entry ? readText(join(this.dir, entry.file)) : null;
    const template = this.basedOn.get(trackId);
    return {
      draft: draftOf(track),
      source: track.source ?? "builtin",
      file: entry?.file ?? null,
      token: trackToken(text),
      fileError: entry?.error ?? null,
      template: template ? { id: template.id, name: template.name } : null,
      templatePrompts: templatePrompts(template),
      templateHooks: templateHooks(template),
    };
  }

  private refresh(): void {
    const all = readdirSync(this.dir);
    const files = all.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort();
    // The list of deleted tracks is part of the signature, so editing it by hand is picked up too.
    const signature = [...files, ...(all.includes(DELETED_FILE) ? [DELETED_FILE] : [])].map((f) => `${f}:${statSync(join(this.dir, f)).mtimeMs}`).join("|");
    if (signature === this.signature) return;
    this.signature = signature;

    const errors: TrackFileError[] = [];
    const deleted = this.deletedIds();
    if (deleted.error) errors.push({ file: DELETED_FILE, error: deleted.error });
    const byId = new Map<string, PromptedTrack>();
    const templates = new Map<string, PromptedTrack>();
    for (const id of STARTING_SET) {
      const template = findTemplate(id);
      // A track file with the id still wins over a remembered deletion, below.
      if (!template || deleted.ids.includes(id)) continue;
      byId.set(id, { ...template, source: "builtin", template: id });
      templates.set(id, template);
    }
    const seen = new Map<string, string>();
    const byFile = new Map<string, { file: string; error: string | null }>();
    for (const file of files) {
      let id: unknown;
      try {
        const raw: unknown = parse(readFileSync(join(this.dir, file), "utf8"));
        id = (raw as { id?: unknown } | null)?.id;
        const template = templateNamed(raw);
        const track = { ...parseTrack(raw, { template }), ...(template ? { template: template.id } : {}) };
        const other = seen.get(track.id);
        if (other) throw new Error(`track id "${track.id}" is also defined in ${other}`);
        seen.set(track.id, file);
        byId.set(track.id, { ...track, source: template ? "customized" : "file" });
        if (template) templates.set(track.id, template);
        else templates.delete(track.id);
        byFile.set(track.id, { file, error: null });
      } catch (err) {
        errors.push({ file, error: errorMessage(err), ...(typeof id === "string" ? { id } : {}) });
        if (typeof id === "string" && !byFile.has(id)) byFile.set(id, { file, error: errorMessage(err) });
      }
    }
    this.tracks = [...byId.values()];
    this.basedOn = templates;
    this.fileErrors = errors;
    this.files = byFile;
  }
}

/**
 * The template a parsed track file is based on: the one it names, else the template with its id
 * (a customized track from before tracks named their template). Throws for a template the plugin lacks.
 */
function templateNamed(raw: unknown): PromptedTrack | undefined {
  const { id, template } = (raw ?? {}) as { id?: unknown; template?: unknown };
  if (typeof template === "string") {
    const found = findTemplate(template);
    if (!found) throw new Error(`based on template "${template}", which this plugin no longer has`);
    return found;
  }
  return typeof id === "string" ? findTemplate(id) : undefined;
}

/** A track file's state: the sha256 of its bytes, or "none" when there's no file. */
export function trackToken(text: string | null): string {
  return text === null ? "none" : createHash("sha256").update(text).digest("hex");
}
