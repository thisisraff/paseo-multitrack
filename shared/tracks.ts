import type { AgentSettings } from "./agent-settings.ts";
import { refsToPaths } from "./attachment-refs.ts";
import { COMMAND_NAME, PLACEHOLDER_NAMES } from "./prompt-placeholders.ts";
import type { OutcomeKind } from "./ball.ts";
import { expandPrompts } from "./library.ts";
import { missingCommand, renderCommand, type Commands } from "./qa.ts";
import { actionView, type DoneAction, type DoneActionView } from "./done-actions.ts";

// A track is the route of steps a type of task is expected to follow; its board shows
// exactly these steps. The templates are track files in the package (server/templates/), and
// users add or override tracks with YAML files (see server/tracks-registry.ts). Prompt text stays
// on the server (decision 37): these shapes say only whether a step is an agent step, and the
// server's own `PromptedTrack` adds the prompts.

export type ExitRule = "auto" | "approve" | "human";

export interface Step {
  id: string;
  name: string;
  /** Whether the step has a prompt, so entering it can start an agent. Ask through `isAgentStep`. */
  agent: boolean;
  /**
   * A script step's command (FEAT-390): its own work is this command, run in the task's workspace,
   * whose exit code is its outcome (0 is done, anything else issues). Ask through `isScriptStep`.
   */
  script?: { command: string; timeoutMinutes?: number };
  /**
   * A merge step (FEAT-430): the tracker merges the task's PR on its own, then routes `done`, or `issues` with
   * why it didn't. Valid only on a track that merges on its own (`Track.merges`). Ask through `isMergeStep`.
   */
  merge?: true;
  exit?: ExitRule;
  /**
   * Where reported outcomes send the task. `done` defaults to the next step; other kinds
   * stay put (needs me) unless routed. `done` still passes the exit rule's approval gate first.
   */
  routes?: Partial<Record<OutcomeKind, string>>;
  /**
   * Continue the session of the agent that last ran this other step (e.g. Fix continues
   * Build, which knows the code it wrote) instead of starting a fresh agent.
   */
  continues?: string;
  /**
   * The changes step of a human step (e.g. Tests & QA → Build): Request changes sends your
   * feedback to the session that last ran it, and the task goes back there.
   */
  changes?: string;
  /**
   * The track's Deploy step: a human step where the task waits while its change ships. What
   * deploying means comes from the task's project (its deploy recipe), not from the track.
   */
  deploy?: true;
  /**
   * An agent step whose prompt needs a project command the project doesn't define is skipped: it
   * goes straight on to its `done` target with a note, and no agent runs (QA without a qa command).
   */
  optional?: true;
  /**
   * Sessions started when a task enters the step (decision 49), apart from the step's own work.
   * What they report never moves the task. Only agent sessions run so far.
   */
  before?: HookSession[];
  /** Sessions started when a task leaves the step. Modelled, but not supported yet: validation refuses them. */
  after?: HookSession[];
}

/**
 * A session a hook starts: an agent, whose prompt stays on the server like a step's, or a script
 * (a command). `name` reads in the ball and the timeline: "QA agent working".
 */
export type HookSession = ({ kind: "agent"; name: string } | { kind: "script"; name: string; command: string; inProject?: true; confirm?: true }) & { optional?: true };

/** How many times a task may enter the same step through routing before it stops and asks you. */
export const MAX_ROUTED_VISITS = 3;

export interface Track {
  id: string;
  name: string;
  description: string;
  /** The prefix of this track's task keys (FEAT in FEAT-12). Optional: see `keyPrefix` for the fallback. */
  key?: string;
  /**
   * Merges on its own (FEAT-430): the track may have merge steps, and a PR closed without merging ends its task.
   * With `authors`, only those authors' PRs (`mergeAuthors`).
   */
  merges?: boolean | { authors: string[] };
  /** Whether a task's workspace is a new git worktree (default) or the project's main checkout. */
  workspace: "worktree" | "main";
  steps: Step[];
  /** Done's actions, when the track's file lists them (decision 57). Undefined: the default (see `doneActionsOf`). */
  done?: DoneActionView[];
  /**
   * A built-in track as shipped, a customized track (your file with a built-in's id, over that
   * built-in), or a track only your file defines. Undefined: built-in.
   */
  source?: TrackOrigin;
  /** The id of the template the track is based on (ADR 0002): its unedited prompts follow that template. */
  template?: string;
}

export type TrackOrigin = "builtin" | "customized" | "file";

/**
 * A step as the server holds it: with the prompt for the agent started there, absent for steps
 * without agent work. `inherited`: a customized track's step whose prompt comes from the built-in
 * track it customizes (an inherited prompt), so it follows plugin updates. `agentSettings`: the agent
 * step's own agent settings (decision 8), which stay on the server like its prompt.
 */
export type PromptedStep = Omit<Step, "before" | "after"> & {
  prompt?: string;
  inherited?: boolean;
  agentSettings?: AgentSettings;
  before?: PromptedHookSession[];
  after?: PromptedHookSession[];
};
/**
 * A hook session as the server holds it: an agent session with its prompt and own agent settings, or
 * a script with its time limit (default 15 minutes). `optional`: a project command it needs that the
 * project lacks skips it, with a note, instead of failing it.
 */
export type PromptedHookSession =
  | { kind: "agent"; name: string; prompt: string; agentSettings?: AgentSettings; /** Its prompt comes from the template, so its problems are warnings. */ inherited?: true; optional?: true }
  | { kind: "script"; name: string; command: string; timeoutMinutes?: number; optional?: true; /** `in: project`: runs in the project's main checkout. */ inProject?: true; /** Waits for your confirmation of the exact command. */ confirm?: true };
export type PromptedTrack = Omit<Track, "steps" | "done"> & { steps: PromptedStep[]; done?: DoneAction[] };

// Both shapes: they have no prompt and no hooks, so a prompted track can hold them as they are.
export const BACKLOG: Step & PromptedStep = { id: "backlog", name: "Backlog", agent: false };
export const DONE: Step & PromptedStep = { id: "done", name: "Done", agent: false };

/** The track new tasks get when nobody picks one. */
export const DEFAULT_TRACK_ID = "feature";

/**
 * The built-in Deploy's hooks (decision 43): the project's `prompts.deploy` for an agent that reports
 * what deploying takes, then its `commands.deploy`, confirmed by you and run in the main checkout.
 * Whichever the project defines run; with neither, Deploy (an optional step) is skipped.
 */
export const DEPLOY_HOOKS: readonly PromptedHookSession[] = [
  { kind: "agent", name: "Deploy plan", prompt: "{prompts.deploy}", optional: true },
  { kind: "script", name: "Deploy", command: "{commands.deploy}", optional: true, confirm: true, inProject: true },
];

/**
 * Feature's check before Tests & QA (decision 82): fails only when the task's branch conflicts with a fresh
 * fetch of its base branch, listing the files; being behind passes, and so does anything it can't tell.
 * `{ echo` keeps a space after the brace, so it isn't read as a placeholder.
 */
export const MERGES_CLEANLY_HOOK: Extract<PromptedHookSession, { kind: "script" }> = {
  kind: "script",
  name: "Merges cleanly",
  command: String.raw`[ -n "$MULTITRACK_BASE" ] || { echo "Can't tell: the task's base branch is unknown."; exit 0; }
git fetch -q origin "$MULTITRACK_BASE" 2>/dev/null || { echo "Can't tell: couldn't fetch $MULTITRACK_BASE from origin."; exit 0; }
files=$(git merge-tree --write-tree --name-only --no-messages HEAD FETCH_HEAD 2>/dev/null); code=$?
[ $code -ne 1 ] || { printf 'Conflicts with origin/%s in:\n%s\nRebase onto origin/%s.\n' "$MULTITRACK_BASE" "$(echo "$files" | tail -n +2)" "$MULTITRACK_BASE"; exit 1; }
[ $code -eq 0 ] && echo "Merges cleanly into origin/$MULTITRACK_BASE." || echo "Can't tell: git merge-tree failed (it needs git 2.38 or later)."`,
};

/**
 * Where tracks come from: the templates plus the user's YAML files on the server, fetched over RPC on
 * the client. Only what starts agents (Workflow, the registry) needs `TrackSource<PromptedTrack>`.
 */
export interface TrackSource<T extends Track = Track> {
  list(): readonly T[];
  find(trackId: string): T | undefined;
}

/** The track new tasks get when nobody picks one: Feature, or your first track once Feature is deleted. */
export function defaultTrack<T extends Track>(source: TrackSource<T>): T | undefined {
  // A track that merges on its own takes only tasks created for a PR, so a new task never lands there by default.
  const own = source.find(DEFAULT_TRACK_ID);
  return own && !own.merges ? own : source.list().find((t) => !t.merges);
}

/** The track a ref names, by id or name in any case, as agents may pass either. */
export function matchTrack<T extends { id: string; name: string }>(tracks: readonly T[], ref: string): T | undefined {
  const wanted = ref.toLowerCase();
  return tracks.find((t) => t.id.toLowerCase() === wanted || t.name.toLowerCase() === wanted);
}

/** The tracks as `id (Name)` pairs, for an error naming the valid ones. */
export function trackChoices(tracks: readonly { id: string; name: string }[]): string {
  return tracks.map((t) => `${t.id} (${t.name})`).join(", ");
}

export function trackSource<T extends Track>(tracks: readonly T[]): TrackSource<T> {
  return { list: () => tracks, find: (id) => tracks.find((t) => t.id === id) };
}

/** What `tracks.list` sends: the track without its prompts, its hooks' and Done's agent prompts and commands included. */
export function trackView(track: PromptedTrack): Track {
  const { done, ...rest } = track;
  return {
    ...rest,
    steps: track.steps.map(({ prompt: _, inherited: _i, agentSettings: _s, before, after, ...step }) => ({
      ...step,
      ...(before ? { before: before.map(hookView) } : {}),
      ...(after ? { after: after.map(hookView) } : {}),
    })),
    ...(done ? { done: done.map(actionView) } : {}),
  };
}

/** A hook session without its prompt. */
export function hookView(session: PromptedHookSession): HookSession {
  const optional = session.optional ? { optional: true as const } : {};
  if (session.kind === "agent") return { kind: "agent", name: session.name, ...optional };
  return { kind: "script", name: session.name, command: session.command, ...optional, ...(session.inProject ? { inProject: true as const } : {}), ...(session.confirm ? { confirm: true as const } : {}) };
}

/** Generic so a `PromptedTrack` gives back its prompted steps. */
export function findStep<C extends Step>(track: { steps: readonly C[] }, stepId: string): C | undefined {
  return track.steps.find((c) => c.id === stepId);
}

/** The step's name, or its id when the track (or the step) is gone, e.g. a track file failed to load. */
export function stepLabel(track: Track | undefined, stepId: string): string {
  return (track && findStep(track, stepId)?.name) ?? stepId;
}

/** Whether entering the step can start an agent: the one question the client asks about prompts. */
export function isAgentStep(step: Step): boolean {
  return step.agent;
}

/** Whether the step's own work is a command (FEAT-390). */
export function isScriptStep(step: Step): boolean {
  return step.script !== undefined;
}

/** The GitHub logins whose PRs a track that merges on its own merges, or null for any PR a task on it holds. */
export function mergeAuthors(track: Pick<Track, "merges">): readonly string[] | null {
  return typeof track.merges === "object" ? track.merges.authors : null;
}

/** Whether the step is a merge step, where the tracker merges the task's PR on its own (FEAT-430). */
export function isMergeStep(step: Step): boolean {
  return step.merge === true;
}

/** Whether entering the step runs work of its own: an agent or a script step, or a merge step. */
export function hasOwnWork(step: Step): boolean {
  return isAgentStep(step) || isScriptStep(step) || isMergeStep(step);
}

/**
 * The step Create and start enters: the step right after Backlog, only when it has work of its own
 * (an agent or a script step). A track that opens with a human step has nothing to start.
 */
export function firstStep<C extends Step>(track: { steps: readonly C[] }): C | undefined {
  const next = track.steps[1];
  return next && hasOwnWork(next) ? next : undefined;
}

/** A step you complete yourself (Tests & QA, Decide): no work of its own, and neither end of the board. */
export function isHumanStep(step: Step): boolean {
  return !hasOwnWork(step) && step.id !== BACKLOG.id && step.id !== DONE.id;
}

/** The track's Deploy step, if it has one (at most one). */
export function deployStep(track: Track): Step | undefined {
  return track.steps.find((c) => c.deploy);
}

/** Where an outcome sends the task from `from`: its route, or for `done` the next step. */
export function routeTarget(track: Track, from: Step, kind: OutcomeKind): Step | undefined {
  const routed = from.routes?.[kind];
  if (routed) return findStep(track, routed);
  return kind === "done" ? track.steps[track.steps.indexOf(from) + 1] : undefined;
}

/**
 * Request changes' detour from a human step (decision 28): script steps after the changes step
 * still run; the first other step is skipped, and the run's `done` goes on to that step's done target.
 * Null when the skipped step would be the human step itself, and on a track that merges on its own,
 * where the skipped step could be the one that judges what merges.
 */
export function requestDetour(track: Track, human: Step): { skipped: Step; returnTo: Step } | null {
  if (track.merges) return null;
  const changes = human.changes ? findStep(track, human.changes) : undefined;
  let skipped = changes && routeTarget(track, changes, "done");
  // Bounded, so script steps whose done routes loop can't hang it.
  for (let i = 0; skipped && isScriptStep(skipped) && i < track.steps.length; i++) skipped = routeTarget(track, skipped, "done");
  if (!skipped || skipped.id === human.id) return null;
  const returnTo = routeTarget(track, skipped, "done");
  return returnTo ? { skipped, returnTo } : null;
}

/** The step a detouring run's `done` enters from `from`: a script step on the way, else the detour's target. */
export function detourStep(track: Track, from: Step, returnTo: Step): Step {
  const next = routeTarget(track, from, "done");
  return next && isScriptStep(next) ? next : returnTo;
}

/**
 * Where an outcome sends the task back (decision 47): a routed outcome other than `done` whose
 * target is an agent step earlier in the track, e.g. Review's `issues` → Build. The target step
 * then reworks its own code rather than starting over from its prompt.
 */
export function sendBackTarget(track: Track, from: Step, kind: OutcomeKind): Step | undefined {
  if (kind === "done" || !from.routes?.[kind]) return undefined;
  const target = routeTarget(track, from, kind);
  if (!target || !isAgentStep(target)) return undefined;
  return track.steps.indexOf(target) < track.steps.indexOf(from) ? target : undefined;
}

/**
 * Where each outcome sends the task from `step`, read from the track itself, for the session's
 * prompt footer: "done → Review; issues → back to Build; question and blocked → stay here for the
 * developer". `doneTo`: this run's detour for `done` (Skip Review).
 */
export function routeSummary(track: Track, step: Step, opts: { doneTo?: Step } = {}): string {
  const parts: string[] = [];
  const next = opts.doneTo ?? routeTarget(track, step, "done");
  if (opts.doneTo || step.exit === "auto") parts.push(`done → ${next?.name ?? DONE.name}`);
  else if (step.exit === "approve") parts.push(`done → waits for the developer's approval, then ${next?.name ?? DONE.name}`);
  const staying: string[] = [];
  for (const kind of ["question", "blocked", "issues"] as const) {
    const target = step.routes?.[kind] ? routeTarget(track, step, kind) : undefined;
    if (!target) staying.push(kind);
    else parts.push(`${kind} → ${sendBackTarget(track, step, kind) ? "back to " : ""}${target.name}`);
  }
  // An agent step without an automatic exit keeps even a done report for the developer.
  if (!parts.some((p) => p.startsWith("done"))) staying.unshift("done");
  if (staying.length) parts.push(`${staying.length > 1 ? `${staying.slice(0, -1).join(", ")} and ${staying.at(-1)}` : staying[0]} → stay here for the developer`);
  return parts.join("; ");
}

export interface AttachedFile {
  name: string;
  /** Absolute path on the daemon's machine. */
  path: string;
}

export interface PromptValues {
  /** The task key, e.g. FEAT-12. */
  key: string;
  title: string;
  description: string;
  prevOutcome: string | null;
  /** The branch the task's worktree branched off. */
  base: string | null;
  /** Newest `done` message per step id. */
  outcomes: Readonly<Record<string, string>>;
  /** The task's attached files; references to them in the description become their paths. */
  attachments?: readonly AttachedFile[];
  /** The project's commands, `{port}` filled in for this session. */
  commands?: Commands;
  /** The project's prompts, for `{prompts.<name>}`. */
  prompts?: Readonly<Record<string, string>>;
  /** This session's round: 1 for the first run of its step (or hook), then one more each time. */
  round?: number;
  /** The newest Request changes feedback since the step (or hook) last ran, if any. */
  feedback?: string | null;
  /** What this entry's hooks found (`hooksFound`). Undefined: the step has none. */
  hooks?: string;
  /** The card's definition version, shown under `{task.description}` so an agent can name it when it edits the card. */
  definitionVersion?: number;
  /** Wraps each filled value in markers naming its placeholder, for the track editor's preview (`promptParts`). */
  mark?: boolean;
}

// Private-use characters around a filled value: start, the placeholder, then the value, then the end.
const MARK_START = "\u{E000}";
const MARK_VALUE = "\u{E001}";
const MARK_END = "\u{E002}";

/** A marked render's text, split into plain parts and the values placeholders filled. */
export function promptParts(marked: string): { text: string; placeholder?: string }[] {
  const parts: { text: string; placeholder?: string }[] = [];
  const pattern = new RegExp(`${MARK_START}([^${MARK_VALUE}]*)${MARK_VALUE}([^${MARK_END}]*)${MARK_END}`, "gu");
  let at = 0;
  for (const m of marked.matchAll(pattern)) {
    if (m.index > at) parts.push({ text: marked.slice(at, m.index) });
    parts.push({ text: m[2]!, placeholder: m[1]! });
    at = m.index + m[0].length;
  }
  if (at < marked.length || parts.length === 0) parts.push({ text: marked.slice(at) });
  return parts;
}

/** What `{hooks}` reads in a step without hooks. */
export const NO_HOOKS = "(this step has no hooks)";

/** Every placeholder; `{outcome.<step id>}` is the newest `done` report of that step. */
const PLACEHOLDER = new RegExp(`\\{(${PLACEHOLDER_NAMES.map((n) => n.replace(".", "\\.")).join("|")}|outcome\\.([a-z][a-z0-9-]*)|commands\\.(${COMMAND_NAME.source.slice(1, -1)})(\\?)?)\\}`, "g");

/**
 * Library and project prompts go in first (`expandPrompts`), so the placeholders inside them are filled
 * like the template's own; then one pass, so placeholder text inside a filled-in value (a description, a
 * report) stays as written.
 */
export function renderPrompt(template: string, track: Track, values: PromptValues): string {
  return renderPlaceholders(expandPrompts(template, values.prompts ?? {}).text, track, values);
}

function renderPlaceholders(template: string, track: Track, values: PromptValues): string {
  const attachments = values.attachments ?? [];
  const command = (name: string) => {
    const cmd = values.commands?.[name];
    return cmd ? renderCommand(cmd) : `(${missingCommand(name)})`;
  };
  const fill = (whole: string, name: string, stepId: string | undefined, commandName: string | undefined, optional: string | undefined) => {
    const value = filled(name, stepId, commandName, optional);
    return values.mark ? `${MARK_START}${whole}${MARK_VALUE}${value}${MARK_END}` : value;
  };
  const filled = (name: string, stepId: string | undefined, commandName: string | undefined, optional: string | undefined): string => {
    if (commandName && optional) return values.commands?.[commandName] ? command(commandName) : "(none set)";
    if (commandName) return command(commandName);
    switch (name) {
      case "task.key":
        return values.key;
      case "task.title":
        return values.title;
      case "task.description": {
        const text = refsToPaths(values.description, attachments).trim() || "(no description yet)";
        return values.definitionVersion === undefined ? text : `${text}\n\n(Definition version ${values.definitionVersion}.)`;
      }
      case "task.base":
        return values.base?.trim() || "(unknown base branch)";
      case "task.attachments":
        return attachmentList(attachments);
      case "prev.outcome":
        return values.prevOutcome?.trim() || "(the previous step reported nothing)";
      case "round":
        return String(values.round ?? 1);
      case "feedback":
        return values.feedback?.trim() || "(none: this is the first round, or the task came back without feedback)";
      case "hooks":
        return values.hooks ?? NO_HOOKS;
    }
    const id = stepId!;
    const report = Object.hasOwn(values.outcomes, id) ? values.outcomes[id]!.trim() : "";
    return report || `(the ${stepLabel(track, id)} step hasn't reported done yet)`;
  };
  return template.replace(PLACEHOLDER, fill);
}

/** "- name: /abs/path" per file. */
export function attachmentList(attachments: readonly AttachedFile[]): string {
  return attachments.length ? attachments.map((a) => `- ${a.name}: ${a.path}`).join("\n") : "(no attached files)";
}

/** Appended to prompts whose template doesn't place `{task.attachments}` itself. */
export function attachmentsBlock(attachments: readonly AttachedFile[]): string {
  if (attachments.length === 0) return "";
  return `\n\n## Attached files\n\nRead them from these paths. Attach files with the \`attach_file\` tool.\n\n${attachmentList(attachments)}`;
}
