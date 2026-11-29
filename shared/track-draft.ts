import type { OutcomeKind } from "./ball.ts";
import { AGENT_SETTING_KEYS, type AgentSettings } from "./agent-settings.ts";
import { checkTrack, doneHook, type TrackProblem } from "./track-schema.ts";
import { DEFAULT_COMMAND_TIMEOUT_MINUTES, actionName, doneActionsOf, type DoneAction, type DoneActionKind } from "./done-actions.ts";
import { BACKLOG, DONE, hasOwnWork, type ExitRule, type PromptedHookSession, type PromptedTrack, type TrackOrigin } from "./tracks.ts";

// The track editor's model of a track: what it shows and edits, and what Save sends. Pure, so
// the server (render, save, preview) and the client (live checks) agree on it.

/** One working step of a draft. `prompt` is set on agent steps; `inherited` marks one that still follows the template. */
export interface DraftStep {
  id: string;
  name: string;
  agent: boolean;
  exit?: ExitRule;
  routes?: Partial<Record<OutcomeKind, string>>;
  continues?: string;
  changes?: string;
  /** An agent step skipped when its prompt needs a command the project doesn't define. */
  optional?: true;
  /** The step's `before` hooks, in order (decision 49). */
  before?: DraftHook[];
  after?: DraftHook[];
  prompt?: string;
  inherited?: boolean;
  /** An agent step's own agent settings (decision 8); a human or `continues` step has none. */
  agentSettings?: AgentSettings;
  /** A script step's command and time limit (FEAT-390). */
  script?: { command: string; timeoutMinutes?: number };
  /** A merge step (FEAT-430): only on a track that merges on its own. */
  merge?: true;
  /** What changing the step's kind took away, so switching back restores it. Only in the editor, like row ids. */
  dropped?: Pick<DraftStep, "prompt" | "inherited" | "continues" | "agentSettings" | "exit" | "script" | "routes" | "optional">;
}

/** A hook session as the draft holds it: whole, prompt and settings included (decision 37 keeps it out of the track list). */
export type DraftHook = PromptedHookSession & { rowId?: string };

/** One of Done's actions in the editor. */
export type DraftDoneAction = DoneAction & { rowId?: string };

/**
 * A whole, resolved track as the editor holds it. Backlog and Done aren't in `steps`: every track
 * has them. `done` is Done's actions, always explicit.
 */
export interface TrackDraft {
  id: string;
  name: string;
  key?: string;
  description: string;
  workspace: "worktree" | "main";
  /** Merges PRs on its own (FEAT-430): allows merge steps. */
  merges?: boolean | { authors: string[] };
  /** The template the track is based on; Save writes it, so the draft is the whole truth. */
  template?: string;
  steps: DraftStep[];
  done: DraftDoneAction[];
}

/** What `tracks.get` answers for one track. */
export interface TrackDefinition {
  draft: TrackDraft;
  source: TrackOrigin;
  /** The track's file in the tracks folder; null for a built-in nobody has customized. */
  file: string | null;
  /** The file's state when read: saving with an older token is a conflict. "none" when there's no file. */
  token: string;
  /** Why the track's file didn't load; the editor then shows the track read-only. */
  fileError: string | null;
  /** The template the track is based on ("Based on Feature"), null for none. */
  template: { id: string; name: string } | null;
  /** The prompts of the template the track is based on, which its steps can inherit: for "Reset to template" and the live checks. */
  templatePrompts: Record<string, string>;
  /** The template's hooks by step id, prompts included, which the track's hooks can inherit. Only the editor's RPCs carry them (decision 37). */
  templateHooks: Record<string, PromptedHookSession[]>;
}

/** The editor's draft of a loaded track. A built-in's agent steps all inherit their prompts. */
export function draftOf(track: PromptedTrack): TrackDraft {
  const builtin = (track.source ?? "builtin") === "builtin";
  return {
    id: track.id,
    name: track.name,
    ...(track.key !== undefined ? { key: track.key } : {}),
    description: track.description,
    workspace: track.workspace,
    ...(track.merges !== undefined ? { merges: track.merges } : {}),
    ...(track.template !== undefined ? { template: track.template } : {}),
    steps: track.steps
      .filter((c) => c.id !== BACKLOG.id && c.id !== DONE.id)
      .map(({ inherited, before, after, ...c }) => ({
        ...c,
        // A built-in's hook agents inherit their prompts, as its agent steps do.
        ...(before ? { before: builtin ? before.map((h) => (h.kind === "agent" ? { ...h, inherited: true as const } : h)) : before } : {}),
        ...(after ? { after } : {}),
        ...(inherited || (builtin && c.agent) ? { inherited: true } : {}),
      })),
    done: doneActionsOf(track),
  };
}

// Row ids (decision 18 of FEAT-377) let an open hook or Done row, and what you typed in it, follow
// the row when it moves. They exist only in the editor: never on the wire or in the file. So does
// what a step's kind change dropped.

let lastRowId = 0;
function freshRowId(): string {
  return `new-${++lastRowId}`;
}

/** The draft with an id on every hook and Done row, by position, so the same draft gets the same ids. */
export function withRowIds(draft: TrackDraft): TrackDraft {
  return {
    ...draft,
    steps: draft.steps.map((c) => (c.before ? { ...c, before: c.before.map((h, i) => ({ ...h, rowId: `${c.id}:${i}` })) } : c)),
    done: draft.done.map((a, i) => ({ ...a, rowId: `done:${i}` })),
  };
}

/** The draft as the wire and the file see it. */
export function withoutRowIds(draft: TrackDraft): TrackDraft {
  const strip = <T extends { rowId?: string }>({ rowId: _, ...row }: T) => row as T;
  return { ...draft, steps: draft.steps.map(({ dropped: _, ...c }) => (c.before ? { ...c, before: c.before.map(strip) } : c)), done: draft.done.map(strip) };
}

/** Whether two drafts say the same thing, whatever their row ids. */
export function sameDraft(a: TrackDraft, b: TrackDraft): boolean {
  // A loaded draft's merges is already resolved over its template, so no key and false both mean off.
  const said = (d: TrackDraft) => JSON.stringify(withoutRowIds({ ...d, merges: d.merges || undefined }));
  return said(a) === said(b);
}

/** The template prompts a track can inherit, by step id (empty for a track based on no template). */
export type TemplatePrompts = Readonly<Record<string, string>>;

/**
 * What the file says about a step: no `agent` (a prompt says it), and an agent step's prompt even
 * while it's inherited, so the file says where its text comes from (a template's is a library reference).
 * The writer and the live checks both go through this, so they can't disagree.
 */
export function fileStep(step: DraftStep, templatePrompt: string | undefined): Record<string, unknown> {
  // Without a prompt a template agent step would inherit its prompt again, so a human step there must say so.
  // A script step's `script:` says it already, and its exit is always auto.
  const exit = step.script || step.merge ? undefined : (step.exit ?? (!step.agent && templatePrompt !== undefined ? "human" : undefined));
  const out: Record<string, unknown> = { id: step.id, name: step.name };
  if (exit !== undefined) out.exit = exit;
  if (step.continues !== undefined) out.continues = step.continues;
  if (step.changes !== undefined) out.changes = step.changes;
  if (step.merge) out.merge = true;
  if (step.optional) out.optional = true;
  if (step.routes && Object.keys(step.routes).length > 0) out.routes = step.routes;
  if (step.agent) out.prompt = step.prompt ?? "";
  if (step.script) {
    out.script = step.script.command;
    if (step.script.timeoutMinutes !== undefined) out.minutes = step.script.timeoutMinutes;
  }
  for (const key of AGENT_SETTING_KEYS) if (step.agentSettings?.[key] !== undefined) out[key] = step.agentSettings[key];
  return out;
}

/** The template hooks a track can inherit, by step id. */
export type TemplateHooks = Readonly<Record<string, readonly PromptedHookSession[]>>;

/**
 * What the file says about a step's hooks: its `before` entries, each agent with its prompt. `undefined` when there's nothing to write: the step has the template's hooks as they
 * are, or no hooks where the template has none. `[]` drops every template hook.
 */
export function fileHooks(step: Pick<DraftStep, "before">, templateHooks?: readonly PromptedHookSession[]): Record<string, unknown>[] | undefined {
  const own = (step.before ?? []).map(fileHook);
  const template = (templateHooks ?? []).map(fileHook);
  return JSON.stringify(own) === JSON.stringify(template) ? undefined : own;
}

/** One hook's `before` entry: an agent's prompt is written even while inherited, as a step's is. */
export function fileHook(hook: DraftHook): Record<string, unknown> {
  const optional = hook.optional ? { optional: true } : {};
  if (hook.kind === "script") {
    return {
      script: hook.command,
      // An unnamed script goes by its command.
      ...(hook.name && hook.name !== hook.command ? { name: hook.name } : {}),
      ...(hook.timeoutMinutes !== undefined ? { minutes: hook.timeoutMinutes } : {}),
      ...optional,
      ...(hook.confirm ? { confirm: true } : {}),
      ...(hook.inProject ? { in: "project" } : {}),
    };
  }
  return { agent: hook.name, prompt: hook.prompt, ...hook.agentSettings, ...optional };
}

/**
 * The editor's live checks: the draft as its file would resolve, with the same rules as loading
 * the file. Problems in inherited prompts are warnings, as when loading.
 */
export function checkDraft(draft: TrackDraft, templatePrompts: TemplatePrompts = {}, templateHooks: TemplateHooks = {}): { track: PromptedTrack | null; problems: TrackProblem[] } {
  const ids = [...new Set([...Object.keys(templatePrompts), ...Object.keys(templateHooks)])];
  const template: PromptedTrack | undefined = ids.length
    ? {
        id: draft.id,
        name: draft.name,
        description: "",
        workspace: "worktree",
        steps: ids.map((id) => ({ id, name: id, agent: templatePrompts[id] !== undefined, ...(templatePrompts[id] !== undefined ? { prompt: templatePrompts[id] } : {}), ...(templateHooks[id] ? { before: [...templateHooks[id]] } : {}) })),
      }
    : undefined;
  const { steps, done, ...settings } = draft;
  const fileSteps = steps.map((c) => {
    const before = fileHooks(c, templateHooks[c.id]);
    const { prompt: _, ...inheriting } = fileStep(c, templatePrompts[c.id]);
    // The live checks keep an unedited step inheriting, so its problems stay warnings, as when loading.
    const own = c.agent && c.inherited && templatePrompts[c.id] !== undefined ? inheriting : fileStep(c, templatePrompts[c.id]);
    return { ...own, ...(before ? { before } : {}) };
  });
  const raw = { ...settings, steps: [...fileSteps, { id: DONE.id, before: done.map(doneHook) }] };
  return checkTrack(raw, { template });
}

function patchStep(draft: TrackDraft, stepId: string, patch: (step: DraftStep) => DraftStep): TrackDraft {
  return { ...draft, steps: draft.steps.map((c) => (c.id === stepId ? patch(c) : c)) };
}

/** Sets step fields; `undefined` removes one. A step that continues another keeps that agent, so it drops its own settings. */
export function setStepField(draft: TrackDraft, stepId: string, patch: Partial<Omit<DraftStep, "id">>): TrackDraft {
  return patchStep(draft, stepId, (c) => {
    const next = { ...c, ...patch };
    return withoutUndefined(next.continues !== undefined ? { ...next, agentSettings: undefined } : next);
  });
}

function patchHooks(draft: TrackDraft, stepId: string, patch: (hooks: DraftHook[]) => DraftHook[]): TrackDraft {
  return patchStep(draft, stepId, ({ before, ...c }) => {
    const hooks = patch(before ?? []);
    return hooks.length ? { ...c, before: hooks } : withoutHookOptional(c);
  });
}

/** A human step is optional only through its hooks (skipped when every one was), so with none left it isn't. A step with its own work keeps its own. */
function withoutHookOptional(step: DraftStep): DraftStep {
  if (hasOwnWork(step) || step.before?.length || !step.optional) return step;
  const { optional: _, ...rest } = step;
  return rest;
}

/**
 * What "+ Add hook" adds: an agent or a script to fill in, a ready-made hook (an optional agent on
 * the project prompt `name`, or an optional script running the project command `name`), or a
 * template hook you removed, by name.
 */
export type NewHook = { kind: "agent" } | { kind: "script" } | { kind: "project-prompt"; name: string } | { kind: "project-command"; name: string } | { kind: "template"; name: string };

/**
 * A new hook at the end of the step's list, with what it needs left empty to fill in. A template
 * hook comes back inherited, in its place among the template's hooks the step still has.
 */
export function addHook(draft: TrackDraft, stepId: string, hook: NewHook, templateHooks: readonly PromptedHookSession[] = []): TrackDraft {
  return patchHooks(draft, stepId, (hooks) => {
    if (hook.kind === "template") {
      const at = templateHooks.findIndex((t) => t.name === hook.name);
      const from = templateHooks[at];
      if (!from) return hooks;
      const added: DraftHook = { ...(from.kind === "agent" ? { ...from, inherited: true as const } : from), rowId: freshRowId() };
      const later = hooks.findIndex((h) => templateHooks.findIndex((t) => t.kind === h.kind && t.name === h.name) > at);
      return later < 0 ? [...hooks, added] : [...hooks.slice(0, later), added, ...hooks.slice(later)];
    }
    const taken = hooks.map((h) => h.name);
    const title = "name" in hook ? hook.name.charAt(0).toUpperCase() + hook.name.slice(1) : "";
    // Named so that `deploy` gives the built-in Deploy's two hooks: "Deploy plan", then "Deploy".
    const added: DraftHook =
      hook.kind === "agent"
        ? { kind: "agent", name: uniqueName("Agent", taken), prompt: "" }
        : hook.kind === "project-prompt"
          ? { kind: "agent", name: uniqueName(`${title} plan`, taken), prompt: `{prompts.${hook.name}}`, optional: true }
          : hook.kind === "project-command"
            ? { kind: "script", name: uniqueName(title, taken), command: `{commands.${hook.name}}`, optional: true }
            : { kind: "script", name: "", command: "", timeoutMinutes: DEFAULT_COMMAND_TIMEOUT_MINUTES };
    return [...hooks, { ...added, rowId: freshRowId() }];
  });
}

/** The template's hooks the step no longer has, which "+ Add hook" offers back. */
export function addableHooks(step: Pick<DraftStep, "before">, templateHooks: readonly PromptedHookSession[] = []): PromptedHookSession[] {
  return templateHooks.filter((t) => !(step.before ?? []).some((h) => h.kind === t.kind && h.name === t.name));
}

/** Moves a hook one place up (-1) or down (1). */
export function moveHook(draft: TrackDraft, stepId: string, index: number, delta: -1 | 1): TrackDraft {
  return patchHooks(draft, stepId, (hooks) => {
    const to = index + delta;
    if (index < 0 || index >= hooks.length || to < 0 || to >= hooks.length) return hooks;
    const next = [...hooks];
    [next[index], next[to]] = [next[to]!, next[index]!];
    return next;
  });
}

export function removeHook(draft: TrackDraft, stepId: string, index: number): TrackDraft {
  return patchHooks(draft, stepId, (hooks) => hooks.filter((_, i) => i !== index));
}

/**
 * Sets a hook's fields; `undefined` removes one. Inheritance matches on the name, so a renamed
 * inherited agent keeps its current text as your own prompt rather than silently losing it.
 */
export function setHook(draft: TrackDraft, stepId: string, index: number, patch: Partial<Record<string, unknown>>): TrackDraft {
  return patchHooks(draft, stepId, (hooks) =>
    hooks.map((h, i) => {
      if (i !== index) return h;
      const next = withoutUndefined({ ...h, ...patch } as DraftHook);
      return next.kind === "agent" && next.inherited && next.name !== h.name ? (({ inherited: _, ...own }) => own)(next) : next;
    }),
  );
}

/** Your prompt for a hook agent: it stops inheriting the template's. */
export function setHookPrompt(draft: TrackDraft, stepId: string, index: number, prompt: string): TrackDraft {
  return patchHooks(draft, stepId, (hooks) => hooks.map((h, i) => (i === index && h.kind === "agent" ? (({ inherited: _, ...own }) => ({ ...own, prompt }))(h) : h)));
}

/** "Reset to template" for a hook agent's prompt: it inherits the template's again. */
export function resetHookPrompt(draft: TrackDraft, stepId: string, index: number, templatePrompt: string): TrackDraft {
  return patchHooks(draft, stepId, (hooks) => hooks.map((h, i) => (i === index && h.kind === "agent" ? { ...h, prompt: templatePrompt, inherited: true as const } : h)));
}

/** Sets a track setting; `undefined` removes it. */
export function setTrackField<K extends Exclude<keyof TrackDraft, "id" | "steps" | "done" | "workspace">>(draft: TrackDraft, field: K, value: TrackDraft[K]): TrackDraft {
  return withoutUndefined({ ...draft, [field]: value });
}

/**
 * "Merges PRs on its own": off is `false`, so it overrides a template that merges; on keeps an author list the
 * track already has. Leaves any merge step for the checks to point out.
 */
export function setMerges(draft: TrackDraft, on: boolean): TrackDraft {
  return { ...draft, merges: on ? draft.merges || true : false };
}

/** A main checkout is shared, so it's never archived: Done archives its sessions instead. */
export function setWorkspace(draft: TrackDraft, workspace: "worktree" | "main"): TrackDraft {
  const done = workspace === "main" ? draft.done.map((a): DraftDoneAction => (a.kind === "archive-workspace" ? { ...a, kind: "archive-sessions" } : a)) : draft.done;
  return { ...draft, workspace, done };
}

/** What "+ Add action" offers: a main checkout has no workspace to archive and no branch of its own. */
export function addableDoneActions(workspace: "worktree" | "main"): DoneActionKind[] {
  return workspace === "main" ? ["archive-sessions", "agent", "command"] : ["archive-workspace", "archive-sessions", "delete-branch", "agent", "command"];
}

/** A new action at the end of Done's list, with what its kind needs left empty to fill in. */
export function addDoneAction(draft: TrackDraft, kind: DoneActionKind): TrackDraft {
  const action: DraftDoneAction =
    kind === "agent"
      ? { kind, ...uniqueAgentName(draft.done), prompt: "" }
      : kind === "command"
        ? { kind, command: "", timeoutMinutes: DEFAULT_COMMAND_TIMEOUT_MINUTES }
        : kind === "delete-branch"
          ? { kind, local: true, remote: true }
          : { kind };
  return { ...draft, done: [...draft.done, { ...action, rowId: freshRowId() }] };
}

// An agent's name is its `agent:` key in the file, which must be unique, so a second one can't stay "Agent".
function uniqueAgentName(done: readonly DoneAction[]): { name?: string } {
  const base = actionName({ kind: "agent" });
  const name = uniqueName(base, done.filter((a) => a.kind === "agent").map(actionName));
  return name === base ? {} : { name };
}

/** `base`, or `base 2`, `base 3`… when it's taken. */
function uniqueName(base: string, taken: readonly string[]): string {
  let name = base;
  for (let n = 2; taken.includes(name); n++) name = `${base} ${n}`;
  return name;
}

/** Moves an action one place up (-1) or down (1) in Done's list; the snapshot always stays first. */
export function moveDoneAction(draft: TrackDraft, index: number, delta: -1 | 1): TrackDraft {
  const to = index + delta;
  if (index < 0 || index >= draft.done.length || to < 0 || to >= draft.done.length) return draft;
  const done = [...draft.done];
  [done[index], done[to]] = [done[to]!, done[index]!];
  return { ...draft, done };
}

export function removeDoneAction(draft: TrackDraft, index: number): TrackDraft {
  return { ...draft, done: draft.done.filter((_, i) => i !== index) };
}

/** Sets an action's fields; `undefined` removes one (a name back to its kind's). */
export function setDoneAction(draft: TrackDraft, index: number, patch: Partial<Record<string, unknown>>): TrackDraft {
  return { ...draft, done: draft.done.map((a, i) => (i === index ? withoutUndefined({ ...a, ...patch } as DraftDoneAction) : a)) };
}

/** Your prompt for the step: it stops inheriting the template's. */
export function setPrompt(draft: TrackDraft, stepId: string, prompt: string): TrackDraft {
  return patchStep(draft, stepId, ({ inherited: _, ...c }) => ({ ...c, prompt }));
}

/** "Reset to template" for one prompt: it inherits the template's again. */
export function resetPrompt(draft: TrackDraft, stepId: string, templatePrompt: string): TrackDraft {
  return patchStep(draft, stepId, (c) => ({ ...c, prompt: templatePrompt, inherited: true }));
}

/**
 * Agent step, script step or human step (the Step choice). A script step keeps its routes and hooks;
 * a human step has no prompt or session, and coming from a script keeps only done's route. An agent step starts from the
 * template's prompt where there is one (inherited), else the starter prompt, as yours. What a change drops stays in
 * `dropped` until Save, and switching back to the kind it came from brings it back.
 */
export function setKind(draft: TrackDraft, stepId: string, kind: "agent" | "human" | "script" | "merge", templatePrompt?: string): TrackDraft {
  return patchStep(draft, stepId, (step) => {
    const { prompt, inherited, continues, changes, agentSettings, script: ownScript, merge, dropped: before, ...c } = step;
    const ownWork = step.agent || !!ownScript;
    const dropped = withoutUndefined({
      ...before,
      ...(step.agent ? { prompt, inherited, continues, agentSettings, exit: c.exit } : {}),
      ...(ownScript ? { script: ownScript } : {}),
      // Only what a human step can't hold: a script's other routes, and optional without hooks. What it holds, its own value (cleared too) decides on the way back.
      ...(ownWork ? { routes: ownScript && c.routes ? withoutUndefined({ ...c.routes, done: undefined }) : undefined, optional: c.before?.length ? undefined : c.optional } : {}),
    });
    const kept = Object.keys(dropped).length ? { dropped } : {};
    // Back from a human step, the routes and optional it couldn't hold return; what was set on the human step wins.
    const routes = dropped.routes || c.routes ? { ...dropped.routes, ...c.routes } : undefined;
    const back = !ownWork && !merge ? withoutUndefined({ routes, optional: c.optional ?? dropped.optional }) : {};
    // A merge step's routes are a script's: whatever it had goes the same way.
    const script = ownScript ?? (merge ? { command: "" } : undefined);
    if (kind === "merge") {
      // The tracker's own work, so nothing a step can set goes with it but its routes.
      const { exit: _e, before: _b, after: _a, optional: _o, ...rest } = c;
      return { ...rest, ...kept, agent: false, merge: true };
    }
    if (kind === "script") {
      // Its exit is always auto, and it runs no agent: what an agent step or a human step had for those goes.
      const { exit: _e, ...rest } = c;
      return { ...rest, ...back, ...kept, agent: false, script: dropped.script ?? { command: "" } };
    }
    if (kind === "human") {
      // A step you finish yourself only routes done.
      const routes = script && c.routes?.done ? { done: c.routes.done } : script ? undefined : c.routes;
      return withoutHookOptional(withoutUndefined({ ...c, ...kept, routes, ...(changes !== undefined ? { changes } : {}), agent: false, exit: "human" }));
    }
    if (dropped.prompt !== undefined) {
      const { script: _s, routes: _r, optional: _o, ...agent } = dropped;
      return { ...c, ...back, ...kept, ...agent, agent: true, exit: agent.exit ?? "auto" };
    }
    const exit = c.exit === "human" || c.exit === undefined ? "auto" : c.exit;
    const own = agentSettings ? { agentSettings } : {};
    return templatePrompt !== undefined ? { ...c, ...back, ...kept, ...own, agent: true, exit, prompt: templatePrompt, inherited: true } : { ...c, ...back, ...kept, ...own, agent: true, exit, prompt: STARTER_PROMPT };
  });
}

/** Where the editor shows a problem, and what the problem list calls that place ("Build · hook Lint"). */
export type ProblemPlace =
  | { kind: "settings"; label: string }
  | { kind: "step"; stepId: string; label: string }
  | { kind: "hook"; stepId: string; index: number; label: string }
  | { kind: "done"; index?: number; label: string };

/** The step fields the step inspector shows problems for; any other goes to Track settings. */
const STEP_FIELDS = new Set<string>(["id", "name", "script", "merge", "exit", "continues", "changes", "routes", "prompt", "before", "after", "optional", ...AGENT_SETTING_KEYS]);

/**
 * Where a problem belongs: its step, one of its hooks, Done or one of Done's actions, or Track
 * settings for what no control owns (the track's id, template or workspace, a step the draft no
 * longer has, an old `deploy` key).
 */
export function problemPlace(problem: TrackProblem, draft: TrackDraft): ProblemPlace {
  const settings = { kind: "settings", label: "Track settings" } as const;
  const index = /^before\.(\d+)/.exec(problem.field ?? "")?.[1];
  if (problem.stepId === DONE.id) {
    const action = index !== undefined ? draft.done[Number(index)] : undefined;
    return action ? { kind: "done", index: Number(index), label: `${DONE.name} · ${actionName(action)}` } : { kind: "done", label: DONE.name };
  }
  const step = draft.steps.find((c) => c.id === problem.stepId);
  if (!step || !STEP_FIELDS.has(problem.field?.split(".")[0] ?? "")) return settings;
  const hook = index !== undefined ? step.before?.[Number(index)] : undefined;
  if (hook) return { kind: "hook", stepId: step.id, index: Number(index), label: `${step.name} · hook ${hook.kind === "script" && (!hook.name || hook.name === hook.command) ? hook.command : hook.name}` };
  return { kind: "step", stepId: step.id, label: step.name };
}

/** The warning before a key prefix change: every card on the track is renamed (CONTEXT.md: Key prefix). */
export function keyRenameNotice(from: string, to: string, count: number, exampleNumber: number | null): string | null {
  if (from === to || count === 0 || exampleNumber === null) return null;
  return `${count} ${count === 1 ? "card" : "cards"} will be renamed ${from}-${exampleNumber} → ${to}-${exampleNumber}`;
}

function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * A new agent step's prompt, yours from the start. The tracker already tells the agent how to
 * report its outcome and where each outcome goes (decision 71), so it only says what to do.
 */
export const STARTER_PROMPT = "Work on {task.key}: {task.title}.\n\n{task.description}\n\nDo this step's work, and follow the repo's agent instructions and docs.\n";

/**
 * A new step after `index` working steps (0: right after Backlog). Its step id comes from
 * its name, made unique on the track, and stays when the step is renamed (decision 41).
 */
export function addStep(draft: TrackDraft, index: number, name: string, kind: "agent" | "human" | "script"): TrackDraft {
  const taken = new Set([BACKLOG.id, DONE.id, ...draft.steps.map((c) => c.id)]);
  const base = stepIdFrom(name);
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  const step: DraftStep =
    kind === "agent" ? { id, name, agent: true, exit: "auto", prompt: STARTER_PROMPT } : kind === "script" ? { id, name, agent: false, script: { command: "" } } : { id, name, agent: false, exit: "human" };
  return { ...draft, steps: [...draft.steps.slice(0, index), step, ...draft.steps.slice(index)] };
}

/** Lowercase letters, digits and dashes, starting with a letter, as the file schema wants. */
function stepIdFrom(name: string): string {
  return idFrom(name, "step", "c");
}

function idFrom(name: string, fallback: string, prefix: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return !slug ? fallback : /^[a-z]/.test(slug) ? slug : `${prefix}-${slug}`;
}

/**
 * A new track's id (decision 55), fixed once it's saved because tasks store it. A track from a
 * template takes the template's id while no track has it (re-adding a deleted Feature gives
 * `feature`). Otherwise the id comes from the name, made unique, and never is a template's id, so
 * a blank track or a copy can't pass for a customized built-in.
 */
export function newTrackId(name: string, options: { taken: readonly string[]; templateIds: readonly string[]; template?: string }): string {
  const { taken, templateIds, template } = options;
  if (template !== undefined && !taken.includes(template)) return template;
  const reserved = new Set([...taken, ...templateIds]);
  const base = idFrom(name, "track", "t");
  let id = base;
  for (let n = 2; reserved.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** A key prefix from a track's name (Docs → DOCS): capitals and digits, starting with a letter, at most 10. */
export function keyFromName(name: string): string {
  const key = name
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/^[0-9]+/, "")
    .slice(0, 10);
  return key || "TASK";
}

/**
 * A copy of a track's draft under a new id, name and key: its steps, routes, settings and
 * prompts. It's based on the same template, and the prompts it inherits stay inherited.
 */
export function copyDraft(source: TrackDraft, id: string, name: string, key: string): TrackDraft {
  return { ...source, id, name, key, steps: source.steps.map((c) => ({ ...c })) };
}

/** A blank track: a new worktree per task, cleanup at Done, and one step you do yourself between Backlog and Done. */
export function blankDraft(id: string, name: string, key: string): TrackDraft {
  return { id, name, key, description: "", workspace: "worktree", steps: [{ id: "work", name: "Work", agent: false, exit: "human" }], done: doneActionsOf({ workspace: "worktree" }) };
}

/** Removes a step. What pointed at it (routes, continues, changes, `{outcome.<id>}`) stays, as problems to fix. */
export function removeStep(draft: TrackDraft, stepId: string): TrackDraft {
  return { ...draft, steps: draft.steps.filter((c) => c.id !== stepId) };
}

/** Moves a step one place left (-1) or right (1) among the working steps. */
export function moveStep(draft: TrackDraft, stepId: string, delta: -1 | 1): TrackDraft {
  const from = draft.steps.findIndex((c) => c.id === stepId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= draft.steps.length) return draft;
  const steps = [...draft.steps];
  [steps[from], steps[to]] = [steps[to]!, steps[from]!];
  return { ...draft, steps };
}

/** Steps that hold tasks but aren't on the draft: saving must say where their tasks go (decision 40). */
export function strandedSteps(draft: TrackDraft, taskCounts: Readonly<Record<string, number>>): { stepId: string; count: number }[] {
  const kept = new Set([BACKLOG.id, DONE.id, ...draft.steps.map((c) => c.id)]);
  return Object.entries(taskCounts)
    .filter(([id, count]) => count > 0 && !kept.has(id))
    .map(([stepId, count]) => ({ stepId, count }));
}
