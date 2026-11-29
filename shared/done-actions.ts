import type { AgentSettings } from "./agent-settings.ts";
import { placeholderProblems, scriptPlaceholderProblems } from "./prompt-placeholders.ts";
import { DONE, findStep, routeTarget, type PromptedStep, type Track } from "./tracks.ts";

// Done actions (CONTEXT.md, ADR 0003, decision 57): what a track runs, in order, when a task
// reaches Done. The snapshot always comes first and isn't a list entry. Pure, so the server, the
// track editor and the board agree on the list and its rules.

/** The cleanup record of a task whose workspace was archived in Paseo by hand, not by a Done action. The Task panel tells the two apart by it. */
export const WORKSPACE_ARCHIVED_IN_PASEO = "Workspace archived in Paseo";

export const DONE_ACTION_KINDS = ["archive-workspace", "archive-sessions", "delete-branch", "agent", "command"] as const;
export type DoneActionKind = (typeof DONE_ACTION_KINDS)[number];

/** Built-in actions: our own code, idempotent, so one cut short by a restart simply runs again. */
export const BUILTIN_ACTION_KINDS: readonly DoneActionKind[] = ["archive-workspace", "archive-sessions", "delete-branch"];

/** How long a command action may run when its file doesn't say. */
export const DEFAULT_COMMAND_TIMEOUT_MINUTES = 15;

/** One of Done's actions as the server holds it, an agent's prompt and own agent settings and a command's text included. */
export type DoneAction =
  | { kind: "archive-workspace" | "archive-sessions"; name?: string }
  | { kind: "delete-branch"; name?: string; local: boolean; remote: boolean }
  | { kind: "agent"; name?: string; prompt: string; agentSettings?: AgentSettings; optional?: true }
  | { kind: "command"; name?: string; command: string; timeoutMinutes: number; optional?: true; /** Runs in the project's main checkout, one per project at a time. */ inProject?: true; /** Waits under Needs you until you confirm the exact command. */ confirm?: true };

/** What `tracks.list` carries: an agent's prompt and a command stay on the server (decision 37). */
export type DoneActionView =
  | { kind: "archive-workspace" | "archive-sessions"; name?: string }
  | { kind: "delete-branch"; name?: string; local: boolean; remote: boolean }
  | { kind: "agent"; name?: string }
  | { kind: "command"; name?: string; timeoutMinutes: number };

const KIND_NAMES: Record<DoneActionKind, string> = {
  "archive-workspace": "Archive the workspace",
  "archive-sessions": "Archive the sessions",
  "delete-branch": "Delete the branch",
  agent: "Agent",
  command: "Command",
};

/** The action's name on the timeline and in progress ("Retro (2/4)"): its own, else its kind's. */
export function actionName(action: { kind: DoneActionKind; name?: string }): string {
  return action.name?.trim() || KIND_NAMES[action.kind];
}

export function kindName(kind: DoneActionKind): string {
  return KIND_NAMES[kind];
}

/**
 * The actions a task reaching Done on `track` runs after the snapshot. A track that doesn't list
 * them archives the task's workspace, or on a main checkout its sessions: by the kind of workspace
 * the task is bound to when it has one (decision 45), else by the track's.
 */
export function doneActionsOf<A extends DoneActionView>(
  track: Pick<Track, "workspace"> & { done?: readonly A[] },
  workspaceKind?: "worktree" | "main" | null,
): (A | { kind: "archive-workspace" | "archive-sessions" })[] {
  if (track.done) return [...track.done];
  return [{ kind: (workspaceKind ?? track.workspace) === "main" ? "archive-sessions" : "archive-workspace" }];
}

/** A step's `before` hooks as the actions its list runs: the same runner as Done's (FEAT-365). */
export function hookActions(step: Pick<PromptedStep, "before">): DoneAction[] {
  return (step.before ?? []).map((hook): DoneAction => {
    const optional = hook.optional ? { optional: true as const } : {};
    if (hook.kind === "script") {
      return { kind: "command", name: hook.name, command: hook.command, timeoutMinutes: hook.timeoutMinutes ?? DEFAULT_COMMAND_TIMEOUT_MINUTES, ...optional, ...scriptKeys(hook) };
    }
    return { kind: "agent", name: hook.name, prompt: hook.prompt, ...(hook.agentSettings ? { agentSettings: hook.agentSettings } : {}), ...optional };
  });
}

/** A script's `in: project` and `confirm`, as its action carries them. */
export function scriptKeys(hook: { inProject?: true; confirm?: true }): { inProject?: true; confirm?: true } {
  return { ...(hook.inProject ? { inProject: true as const } : {}), ...(hook.confirm ? { confirm: true as const } : {}) };
}

/** What a start says while the step's hooks run first (FEAT-365): its agent starts after them. */
export function hooksRunning(stepName: string): string {
  return `${stepName}'s hooks are running; its agent starts after them`;
}

/**
 * What a hook agent's done lets go ahead, for its footer: the step's own work, or on Done the next
 * action, and after the last one the wrap-up's end.
 */
export function hookNext(step: { id: string; name: string; agent: boolean } & Pick<PromptedStep, "before" | "script">, actions: readonly DoneAction[], index: number): string {
  if (step.id !== DONE.id) {
    if (index + 1 < actions.length) return `${step.name} go on to its next hook`;
    // A step you finish yourself has no work of its own after its hooks: it waits for you.
    return step.agent ? `${step.name}'s own work start` : step.script ? `${step.name} run its command` : `${step.name} wait for the developer`;
  }
  const next = actions[index + 1];
  return next ? `${actionName(next)} start` : `${step.name}'s wrap-up finish`;
}

/**
 * Whether finishing `stepId` (approving it, or "Done with" it) reaches Done and archives the
 * workspace, so a view inside that workspace should leave first. On a main checkout, archiving the
 * sessions makes the task let go of the workspace too.
 */
export function finishingArchives(track: Track, stepId: string): boolean {
  const from = findStep(track, stepId);
  return !!from && routeTarget(track, from, "done")?.id === DONE.id && doneArchives(track);
}

/** Whether reaching the track's Done takes the task's workspace away: a view inside it should leave first. */
export function doneArchives(track: Track): boolean {
  return doneActionsOf(track).some((a) => a.kind === "archive-workspace" || (a.kind === "archive-sessions" && track.workspace === "main"));
}

/** What `tracks.list` sends for an action: without an agent's prompt or a command's text. */
export function actionView(action: DoneAction): DoneActionView {
  if (action.kind === "agent") return withName({ kind: "agent" }, action.name);
  if (action.kind === "command") return withName({ kind: "command", timeoutMinutes: action.timeoutMinutes }, action.name);
  return action;
}

function withName<T extends object>(view: T, name: string | undefined): T & { name?: string } {
  return name === undefined ? view : { ...view, name };
}

/** Where a problem with one of Done's actions shows: on Done, at `before.<index>` (its hook). */
export interface DoneActionProblem {
  message: string;
  stepId: "done";
  field: string;
  line?: number;
  suggestion?: string;
  severity: "error" | "warning";
}

/** The kinds that run in the task's workspace, so must come before anything that takes it away. */
const NEEDS_WORKSPACE: readonly DoneActionKind[] = ["agent", "command"];

/**
 * What's wrong with a list of Done actions on a track whose workspace is `workspace`: the order
 * rules (nothing that needs the worktree after it's archived; deleting the branch only once no
 * worktree has it checked out), one archive and one delete at most, what a main checkout can't do,
 * and an agent's placeholders, checked against the track's `steps` like a step prompt's.
 */
export function doneActionProblems(
  actions: readonly DoneAction[],
  workspace: "worktree" | "main",
  steps: readonly { id: string; name: string; agent: boolean }[],
): DoneActionProblem[] {
  const problems: DoneActionProblem[] = [];
  const at = (index: number, message: string, severity: "error" | "warning" = "error", extra: Pick<DoneActionProblem, "line" | "suggestion"> = {}) =>
    problems.push({ message: `done: ${message}`, stepId: "done", field: `before.${index}`, ...extra, severity });
  const main = workspace === "main";
  // What takes the workspace away: archiving it, or on a main checkout letting go of it with the sessions.
  const takesWorkspace = (a: DoneAction) => a.kind === "archive-workspace" || (main && a.kind === "archive-sessions");
  const archiveAt = actions.findIndex((a) => a.kind === "archive-workspace");
  let archive: DoneAction | undefined;
  let deletes = 0;
  let workspaceGone: DoneAction | undefined;
  actions.forEach((action, i) => {
    const name = actionName(action);
    if (main && action.kind === "archive-workspace") at(i, "a main-checkout track can't archive the workspace (it's shared): archive the sessions instead");
    else if (main && action.kind === "delete-branch") at(i, "a main-checkout track has no branch of its own to delete");
    else if (action.kind === "archive-workspace" || action.kind === "archive-sessions") {
      if (archive) at(i, `Done archives once: ${name} comes after ${actionName(archive)}`);
      archive ??= action;
    } else if (action.kind === "delete-branch") {
      if (deletes++ > 0) at(i, `${name} appears twice`);
      else if (!action.local && !action.remote) at(i, `${name} needs local, remote or both`);
      else if (archiveAt > i) at(i, `${name} must come after ${actionName(actions[archiveAt]!)} (git won't delete a branch a worktree has checked out)`);
      else if (archiveAt < 0 && action.local) at(i, `${name}: the worktree keeps the branch checked out, so only the remote branch can go. Archive the workspace first to delete it locally too`, "warning");
    }
    if (NEEDS_WORKSPACE.includes(action.kind) && workspaceGone) {
      at(i, `${name} needs the ${main ? "workspace" : "worktree"}, so it must come before ${actionName(workspaceGone)}`);
    }
    if (action.kind === "agent") {
      for (const p of placeholderProblems(action.prompt, steps, "done")) {
        const message = p.message.replace(/^done: prompt uses/, `${name} uses`);
        at(i, `${message} (line ${p.line}${p.suggestion ? `; did you mean ${p.suggestion}?` : ""})`, "error", { line: p.line, ...(p.suggestion ? { suggestion: p.suggestion } : {}) });
      }
    }
    if (action.kind === "command") for (const message of scriptPlaceholderProblems(action.command)) at(i, `${name}: ${message}`);
    if (takesWorkspace(action)) workspaceGone ??= action;
  });
  return problems;
}
