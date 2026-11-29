import { z } from "zod";
import { AGENT_SETTING_KEYS, agentSettingsProblems, agentSettingsSchema, settingsOf } from "./agent-settings.ts";
import { OUTCOME_KINDS } from "./ball.ts";
import { placeholderProblems, scriptPlaceholderProblems } from "./prompt-placeholders.ts";
import { KEY_PREFIX } from "./task-key.ts";
import { BACKLOG, DEPLOY_HOOKS, DONE, findStep, type PromptedStep, type PromptedHookSession, type PromptedTrack } from "./tracks.ts";
import { DEFAULT_COMMAND_TIMEOUT_MINUTES, actionName as doneActionName, doneActionProblems, type DoneAction } from "./done-actions.ts";

const outcomeKind = z.enum(OUTCOME_KINDS);

const scriptMinutes = z.number().int().min(1, "a script's time limit is 1 to 240 minutes").max(240, "a script's time limit is 1 to 240 minutes").optional();

/**
 * A hook session as a file writes it: `agent: <name>` with a prompt, or `script: <command>` with an
 * optional time limit (FEAT-365, the same keys as Done's). `optional: true`: a project command it needs
 * that the project lacks skips it instead of failing it. Loose on purpose: `checkTrack` says what's
 * missing in words the file's author can act on.
 */
const hookSessionSchema = z.strictObject({
  agent: z.string().min(1, "a before session needs a name").optional(),
  prompt: z.string().optional(),
  script: z.string().min(1, "a script needs a command").optional(),
  minutes: scriptMinutes,
  optional: z.literal(true).optional(),
  /** A script that runs in the project's main checkout (decision 43). */
  in: z.literal("project").optional(),
  /** A script that waits for your confirmation of the exact command. */
  confirm: z.literal(true).optional(),
  name: z.string().min(1).optional(),
  /** Only Done's `before` runs built-ins: elsewhere it's refused, not ignored. */
  builtin: z.string().optional(),
  ...agentSettingsSchema.shape,
});

/** A hook session as `tracks.list` and the track editor send it: never with its prompt. */
const hookSessionViewSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("agent"), name: z.string(), optional: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal("script"), name: z.string(), command: z.string(), optional: z.literal(true).optional(), inProject: z.literal(true).optional(), confirm: z.literal(true).optional() }),
]);

/** A hook session in a track editor draft: whole, with an agent's prompt. Only the editor's own RPCs carry it (decision 37). */
export const draftHookSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("agent"),
    name: z.string(),
    prompt: z.string(),
    inherited: z.literal(true).optional(),
    optional: z.literal(true).optional(),
    agentSettings: agentSettingsSchema.optional(),
  }),
  z.object({
    kind: z.literal("script"),
    name: z.string(),
    command: z.string(),
    timeoutMinutes: z.number().optional(),
    optional: z.literal(true).optional(),
    confirm: z.literal(true).optional(),
    inProject: z.literal(true).optional(),
  }),
]);

const stepSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/, "step ids are lowercase letters, digits and dashes"),
  name: z.string().min(1),
  prompt: z.string().min(1, "an agent step needs a prompt").optional(),
  exit: z.enum(["auto", "approve", "human"]).optional(),
  routes: z.partialRecord(outcomeKind, z.string()).optional(),
  continues: z.string().optional(),
  changes: z.string().optional(),
  deploy: z.literal(true).optional(),
  optional: z.literal(true).optional(),
  /** A merge step (FEAT-430), on a track with `merges: true`. */
  merge: z.literal(true).optional(),
  /** A script step's command (FEAT-390), with its time limit. */
  script: z.string().min(1, "a script needs a command").optional(),
  minutes: scriptMinutes,
  /** Never valid on a step: here only so the refusal says why rather than "unrecognized key". */
  confirm: z.literal(true).optional(),
  in: z.literal("project").optional(),
  ...agentSettingsSchema.shape,
  before: z.array(hookSessionSchema).optional(),
  after: z.array(hookSessionSchema).optional(),
});

const actionName = z.string().optional();

/**
 * One of Done's `before` hooks as a track file writes it (decision 57): `agent: <name>` with a
 * prompt, `script: <command>` with an optional time limit, or `builtin:` one of Done's own actions.
 * Loose, like `hookSessionSchema`: `doneHooks` says what's wrong in words the file's author can act on.
 */
const doneHookSchema = z.strictObject({
  agent: z.string().min(1).optional(),
  prompt: z.string().optional(),
  script: z.string().min(1).optional(),
  minutes: scriptMinutes,
  optional: z.literal(true).optional(),
  in: z.literal("project").optional(),
  confirm: z.literal(true).optional(),
  builtin: z.enum(["archive-workspace", "archive-sessions", "delete-branch"]).optional(),
  name: z.string().min(1).optional(),
  local: z.boolean().optional(),
  remote: z.boolean().optional(),
  ...agentSettingsSchema.shape,
});
type DoneHook = z.output<typeof doneHookSchema>;

/** The optional last entry of a file's steps: Done, with its `before` hooks. */
const doneEntrySchema = z.strictObject({
  id: z.literal(DONE.id),
  name: z.string().min(1).optional(),
  before: z.array(doneHookSchema).optional(),
  after: z.array(z.unknown()).optional(),
});

/** `true`, `false`, or the GitHub logins (as gh reports them: `app/dependabot` for an app) whose PRs the track merges. */
const mergesSchema = z.union([
  z.boolean(),
  z.strictObject({ authors: z.array(z.string().min(1)) }).refine((m) => m.authors.length > 0, "authors lists no one: list the GitHub logins whose PRs it merges, or say merges: true"),
]);

export const trackSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]*$/, "track ids are lowercase letters, digits and dashes"),
  name: z.string().min(1),
  key: z.string().regex(KEY_PREFIX, "keys are a capital letter, then up to 9 capitals or digits (e.g. DOC)").optional(),
  description: z.string().default(""),
  workspace: z.enum(["worktree", "main"]).default("worktree"),
  /** Merges on its own (FEAT-430): allows merge steps. `false` turns off a template's `true`; a map narrows it to some authors' PRs. */
  merges: mergesSchema.optional(),
  // Kept only to say what replaced it, rather than "unrecognized key".
  cleanup: z.unknown().refine((v) => v === undefined, "cleanup was removed: list Done's before hooks instead").optional(),
  /** The template the track is based on. A file with a template's id that leaves this out is based on that template. */
  template: z.string().regex(/^[a-z][a-z0-9-]*$/, "template ids are lowercase letters, digits and dashes").optional(),
  steps: z.array(stepSchema).min(1),
});

/**
 * A track as `tracks.list` sends it: each step says whether it's an agent step instead of
 * carrying its prompt (decision 37). Strict, so a reply that still carries prompts fails to parse
 * instead of quietly shipping them.
 */
export const trackViewSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  key: z.string().optional(),
  description: z.string(),
  workspace: z.enum(["worktree", "main"]),
  merges: mergesSchema.optional(),
  source: z.enum(["builtin", "customized", "file"]).optional(),
  template: z.string().optional(),
  /** Done's actions without an agent's prompt or a command's text. */
  done: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("archive-workspace"), name: actionName }),
        z.strictObject({ kind: z.literal("archive-sessions"), name: actionName }),
        z.strictObject({ kind: z.literal("delete-branch"), name: actionName, local: z.boolean(), remote: z.boolean() }),
        z.strictObject({ kind: z.literal("agent"), name: actionName }),
        z.strictObject({ kind: z.literal("command"), name: actionName, timeoutMinutes: z.number() }),
      ]),
    )
    .optional(),
  steps: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      agent: z.boolean(),
      exit: z.enum(["auto", "approve", "human"]).optional(),
      routes: z.partialRecord(outcomeKind, z.string()).optional(),
      continues: z.string().optional(),
      changes: z.string().optional(),
      deploy: z.literal(true).optional(),
      optional: z.literal(true).optional(),
      merge: z.literal(true).optional(),
      script: z.strictObject({ command: z.string(), timeoutMinutes: z.number().optional() }).optional(),
      before: z.array(hookSessionViewSchema).optional(),
      after: z.array(hookSessionViewSchema).optional(),
    }),
  ),
});

/**
 * A track editor draft on the wire. Looser than the file schema on purpose: a draft may be
 * invalid while you edit it, and `checkTrack` says what's wrong.
 */
export const trackDraftSchema = z.object({
  id: z.string(),
  name: z.string(),
  key: z.string().optional(),
  description: z.string(),
  workspace: z.enum(["worktree", "main"]),
  merges: mergesSchema.optional(),
  template: z.string().optional(),
  steps: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      agent: z.boolean(),
      exit: z.enum(["auto", "approve", "human"]).optional(),
      routes: z.partialRecord(outcomeKind, z.string()).optional(),
      continues: z.string().optional(),
      changes: z.string().optional(),
      optional: z.literal(true).optional(),
      merge: z.literal(true).optional(),
      script: z.object({ command: z.string(), timeoutMinutes: z.number().optional() }).optional(),
      before: z.array(draftHookSchema).optional(),
      after: z.array(draftHookSchema).optional(),
      prompt: z.string().optional(),
      inherited: z.boolean().optional(),
      agentSettings: agentSettingsSchema.optional(),
    }),
  ),
  /** Done's actions with their prompts and commands, which may be empty while you edit them. */
  done: z.array(
    z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("archive-workspace"), name: actionName }),
      z.object({ kind: z.literal("archive-sessions"), name: actionName }),
      z.object({ kind: z.literal("delete-branch"), name: actionName, local: z.boolean(), remote: z.boolean() }),
      z.object({ kind: z.literal("agent"), name: actionName, prompt: z.string(), agentSettings: agentSettingsSchema.optional(), optional: z.literal(true).optional() }),
      z.object({
        kind: z.literal("command"),
        name: actionName,
        command: z.string(),
        timeoutMinutes: z.number(),
        optional: z.literal(true).optional(),
        confirm: z.literal(true).optional(),
        inProject: z.literal(true).optional(),
      }),
    ]),
  ),
});

export const trackDefinitionSchema = z.object({
  draft: trackDraftSchema,
  source: z.enum(["builtin", "customized", "file"]),
  file: z.string().nullable(),
  token: z.string(),
  fileError: z.string().nullable(),
  /** The template the track is based on, null for none. */
  template: z.object({ id: z.string(), name: z.string() }).nullable(),
  templatePrompts: z.record(z.string(), z.string()),
  /** The template's hooks by step id, prompts included: only the editor's RPCs carry them (decision 37). */
  templateHooks: z.record(z.string(), z.array(draftHookSchema)),
  /** The newest task number on the track, for the key-prefix warning's example. */
  lastTaskNumber: z.number().nullable(),
  /** Tasks per step id, for stranded-task targets and the key-prefix warning. */
  taskCounts: z.record(z.string(), z.number()),
  /** Agents running for the track's tasks: what deleting the track stops. */
  runningAgents: z.number(),
});

/** One thing wrong with a track, placed where the editor can show it. */
export interface TrackProblem {
  /** The whole message, as `parseTrack` reports it. */
  message: string;
  stepId?: string;
  /** The key it's about: `routes`, `continues`, `prompt`; a dotted path for shape problems. */
  field?: string;
  /** 1-based line inside the prompt. */
  line?: number;
  /** "did you mean" text, when one is obvious. */
  suggestion?: string;
  /** Warnings don't stop a track loading. */
  severity: "error" | "warning";
  /** The problem is in a prompt the track inherits from its template (a step's or a hook agent's). */
  inherited?: true;
}

/**
 * Everything that makes a track valid, in one place: shape, Backlog and Done, references
 * between steps and the exit rule. The registry, the server's save and the editor's live
 * checks all ask this. `track` is null when any problem is an error.
 */
export function checkTrack(raw: unknown, options: { template?: PromptedTrack } = {}): { track: PromptedTrack | null; problems: TrackProblem[] } {
  const { template } = options;
  const file = fileSteps(raw);
  if (file.problem) return { track: null, problems: [file.problem] };
  const split = splitDone(template && customizes(file.raw, template) ? overTemplate(file.raw, template) : file.raw, file.key);
  const result = trackSchema.safeParse(split.raw);
  const entry = split.entry === undefined ? undefined : doneEntrySchema.safeParse(split.entry);
  const shape: TrackProblem[] = [...split.problems];
  if (!result.success) {
    const rawSteps = (split.raw as { steps?: unknown } | null)?.steps;
    shape.push(
      ...result.error.issues.map((i) => {
        const path = i.path.map(String);
        // The path names the key the file used, so an older file's problem points into its columns:.
        if (path[0] === "steps") path[0] = file.key;
        const message = `${path.join(".") || "track"}: ${i.message}`;
        if (path[0] === file.key && path.length > 2 && Array.isArray(rawSteps)) {
          const id = (rawSteps[Number(path[1])] as { id?: unknown } | undefined)?.id;
          return { message, ...(typeof id === "string" ? { stepId: id } : {}), field: path.slice(2).join("."), severity: "error" as const };
        }
        return { message, ...(path.length ? { field: path.join(".") } : {}), severity: "error" as const };
      }),
    );
  }
  if (entry && !entry.success) {
    shape.push(
      ...entry.error.issues.map((i) => {
        const path = i.path.map(String);
        const keys = i.code === "unrecognized_keys" ? i.keys : [];
        // A hook's problem goes on the hook; an unknown key on Done, on that key.
        const field = path[0] === "before" && path.length > 1 ? path.slice(0, 2).join(".") : (path[0] ?? keys[0] ?? "id");
        return { message: `done${path.length ? `.${path.join(".")}` : ""}: ${i.message}`, stepId: DONE.id, field, severity: "error" as const };
      }),
    );
  }
  if (shape.length > 0 || !result.success || (entry && !entry.success)) return { track: null, problems: shape };
  const { steps: stepsInFile, ...track } = result.data;
  // `agent` isn't a key of the file: a step with a prompt is an agent step. In a track based on a
  // template, a template agent step the file gives no prompt keeps the template's, unless it says `exit: human`.
  // Hooks follow the same idea: a step the file gives no `before` keeps the template's (an empty list drops them).
  const builtinOutsideDone = new Set<string>();
  const hookSettingProblems: [string, string][] = [];
  const droppedHooks: [string, string][] = [];
  const stepKeyProblems: [string, string][] = [];
  const mergeProblems: [string, string][] = [];
  const steps: PromptedStep[] = stepsInFile.map(({ before: rawBefore, after: fileAfter, provider, model, mode, effort, script, minutes, confirm, in: inProject, ...rest }) => {
    const agentSettings = settingsOf({ provider, model, mode, effort });
    const c = { ...rest, ...(agentSettings ? { agentSettings } : {}) };
    const keyProblem = (message: string) => stepKeyProblems.push([c.id, `${c.id}: ${message}`]);
    if (c.merge) {
      const mergeProblem = (message: string) => mergeProblems.push([c.id, `${c.id}: ${message}`]);
      // The tracker's own work: nothing the file says could change how it merges, so nothing else goes on it.
      const refused = { prompt: c.prompt, script, minutes, confirm, in: inProject, before: rawBefore, after: fileAfter, provider, model, mode, effort, continues: c.continues, changes: c.changes, deploy: c.deploy, optional: c.optional };
      for (const [key, value] of Object.entries(refused)) if (value !== undefined) mergeProblem(`${key} is not supported on a merge step`);
      if (c.exit !== undefined && c.exit !== "auto") mergeProblem("a merge step's exit is auto");
      // A refused merge must land somewhere, so a task never sits in the step with nothing to do.
      if (!c.routes?.issues) mergeProblem("a merge step needs an issues route, for a PR it doesn't merge");
      if (c.id === BACKLOG.id) mergeProblem("Backlog can't be a merge step");
      return { ...rest, agent: false };
    }
    if (script === undefined) {
      if (minutes !== undefined) keyProblem("minutes only go with script");
      for (const [key, value] of [["confirm", confirm], ["in", inProject]] as const) if (value !== undefined) keyProblem(`${key} only goes with script`);
    } else {
      // A script step runs unattended in the task's workspace, and only its exit code moves it (FEAT-390).
      if (c.prompt !== undefined) keyProblem("prompt and script can't both be set");
      const refused = { provider, model, mode, effort, continues: c.continues, changes: c.changes, deploy: c.deploy, confirm, in: inProject };
      for (const [key, value] of Object.entries(refused)) if (value !== undefined) keyProblem(`${key} is not supported on a script step`);
      if (c.exit !== undefined && c.exit !== "auto") keyProblem("a script step's exit is auto");
      for (const message of scriptPlaceholderProblems(script)) keyProblem(message);
    }
    const scriptStep = script !== undefined ? { script: { command: script, ...(minutes !== undefined ? { timeoutMinutes: minutes } : {}) } } : {};
    if (rawBefore?.some((h) => h.builtin !== undefined)) builtinOutsideDone.add(c.id);
    for (const h of [...(rawBefore ?? []), ...(fileAfter ?? [])]) {
      const own = settingsOf(h);
      if (h.minutes !== undefined && h.script === undefined) hookSettingProblems.push([c.id, `${c.id}: minutes only go with script`]);
      for (const key of ["in", "confirm"] as const) if (h[key] !== undefined && h.script === undefined) hookSettingProblems.push([c.id, `${c.id}: ${key} only goes with script`]);
      if (own && h.script !== undefined) hookSettingProblems.push([c.id, `${c.id}: ${AGENT_SETTING_KEYS.find((k) => h[k] !== undefined)} only goes with agent`]);
      else for (const message of agentSettingsProblems(own)) hookSettingProblems.push([c.id, `${c.id}: ${message}`]);
    }
    const fileBefore = rawBefore?.filter((h) => h.builtin === undefined);
    const templateHooks = template && findStep(template, c.id)?.before;
    // In a template-based file, a prompt-less agent the template can't fill in is left out, with a warning (an old
    // customized track may still list a hook the template has since dropped).
    const unfillable = (h: z.infer<typeof hookSessionSchema>) =>
      !!template && h.script === undefined && h.prompt === undefined && !templateHooks?.some((t) => t.kind === "agent" && t.name === (h.agent ?? h.name));
    for (const h of fileBefore ?? []) if (unfillable(h)) droppedHooks.push([c.id, h.agent ?? h.name ?? ""]);
    const kept = fileBefore?.filter((h) => !unfillable(h));
    // An older file's `deploy: true` without hooks of its own gets the built-in Deploy's (decision 43).
    const aliasHooks = c.deploy && !templateHooks ? DEPLOY_HOOKS : undefined;
    const before = kept ? kept.map((h) => hookSession(h, templateHooks)) : (templateHooks ?? aliasHooks)?.map((h) => (h.kind === "agent" ? { ...h, inherited: true as const } : h));
    const hooks = { ...(before ? { before } : {}), ...(fileAfter ? { after: fileAfter.map((h) => hookSession(h)) } : {}) };
    const templatePrompt = template && c.exit !== "human" && script === undefined ? findStep(template, c.id)?.prompt : undefined;
    // The editor writes an untouched prompt into the file on save: the template's own text is still inherited.
    const inherited = c.prompt === undefined || c.prompt === templatePrompt ? templatePrompt : undefined;
    if (inherited !== undefined) return { ...c, ...hooks, prompt: inherited, inherited: true, agent: true };
    return { ...c, ...hooks, ...scriptStep, agent: c.prompt !== undefined && script === undefined };
  });
  if (steps[0]?.id !== BACKLOG.id) steps.unshift(BACKLOG);
  const doneEntry = entry?.success ? entry.data : undefined;
  steps.push(doneEntry?.name ? { ...DONE, name: doneEntry.name } : DONE);
  const hooks = doneEntry?.before && doneHooks(doneEntry.before);
  const done = hooks?.actions;

  const ids = steps.map((c) => c.id);
  const problems: TrackProblem[] = [];
  const error = (stepId: string | undefined, field: string, message: string) => problems.push({ message, ...(stepId ? { stepId } : {}), field, severity: "error" });
  // A problem in an inherited prompt is a warning: a plugin update or a removed step mustn't stop the whole file loading.
  // The editor writes an inherited prompt into the file on save, so the template's own text still only warns.
  const templateText = (c: PromptedStep) => !!template && c.prompt !== undefined && c.prompt === findStep(template, c.id)?.prompt;
  const problem = (c: PromptedStep, field: string, message: string, at: Pick<TrackProblem, "line" | "suggestion"> = {}) =>
    problems.push({ message, stepId: c.id, field, ...at, ...(c.inherited || templateText(c) ? { severity: "warning" as const, inherited: true as const } : { severity: "error" as const }) });
  const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
  if (duplicate) error(duplicate, "id", `step "${duplicate}" appears twice`);
  for (const c of steps) {
    for (const [kind, target] of Object.entries(c.routes ?? {})) {
      if (!ids.includes(target)) error(c.id, "routes", `${c.id}: route ${kind} → "${target}" isn't a step`);
    }
    if (c.continues !== undefined) {
      const from = steps.find((x) => x.id === c.continues);
      if (!from) error(c.id, "continues", `${c.id}: continues "${c.continues}", which isn't a step`);
      else if (!from.prompt) error(c.id, "continues", `${c.id}: continues "${c.continues}", which has no agent`);
    }
    if (c.changes !== undefined) {
      const to = steps.find((x) => x.id === c.changes);
      // A step you finish yourself (no prompt), as "Done with <step>" and Request changes both need.
      if (c.prompt !== undefined) error(c.id, "changes", `${c.id}: only a human step can name a changes step (it has a prompt)`);
      else if (!to) error(c.id, "changes", `${c.id}: changes "${c.changes}", which isn't a step`);
      else if (!to.prompt) error(c.id, "changes", `${c.id}: changes "${c.changes}", which has no agent`);
    }
    for (const p of c.prompt === undefined ? [] : placeholderProblems(c.prompt, steps, c.id)) {
      const where = `line ${p.line}${p.suggestion ? `; did you mean ${p.suggestion}?` : ""}`;
      problem(c, "prompt", `${p.message} (${where})`, { line: p.line, ...(p.suggestion ? { suggestion: p.suggestion } : {}) });
    }
    const templateHook = (h: PromptedHookSession) => !!template && findStep(template, c.id)?.before?.some((t) => t.kind === "agent" && h.kind === "agent" && t.name === h.name && t.prompt === h.prompt) === true;
    hookProblems(c, steps, error, (field, message) => problems.push({ message, stepId: c.id, field, severity: "warning", inherited: true }), templateHook);
    for (const [stepId, name] of droppedHooks) {
      if (stepId === c.id) problems.push({ message: `${c.id}: the before session "${name}" has no prompt, and the template has none to inherit; it was left out`, stepId: c.id, field: "before", severity: "warning" });
    }
    for (const [stepId, message] of stepKeyProblems) if (stepId === c.id) error(c.id, "script", message);
    for (const [stepId, message] of mergeProblems) if (stepId === c.id) error(c.id, "merge", message);
    for (const [stepId, message] of hookSettingProblems) if (stepId === c.id) error(c.id, "before", message);
    if (builtinOutsideDone.has(c.id)) error(c.id, "before", `${c.id}: a builtin session runs only in Done's before hooks`);
    // A script step's and a merge step's other checks are their own (above): their outcome is routed like an agent's.
    if (c.script || c.merge) continue;
    const isHuman = c.prompt === undefined && c.id !== BACKLOG.id && c.id !== DONE.id;
    if (isHuman && Object.keys(c.routes ?? {}).some((kind) => kind !== "done")) error(c.id, "routes", `${c.id}: a human step can only route done`);
    settingsProblems(c, error);
    if (c.exit && !c.prompt && c.exit !== "human") error(c.id, "exit", `${c.id}: exit "${c.exit}" needs a prompt (an agent step)`);
    if (c.deploy) {
      // You finish Deploy yourself, like Tests & QA; what it runs comes from the project's deploy recipe.
      if (c.id === BACKLOG.id || c.id === DONE.id) error(c.id, "deploy", `${c.id}: Backlog and Done can't be a deploy step`);
      else if (c.prompt !== undefined) error(c.id, "deploy", `${c.id}: a deploy step can't have a prompt (it's a step you finish yourself)`);
      else if (c.exit !== undefined && c.exit !== "human") error(c.id, "deploy", `${c.id}: a deploy step's exit is human`);
    }
  }
  for (const c of stepsInFile) {
    if (c.deploy && c.before) problems.push({ message: `${c.id}: deploy: true with a before of its own only makes the step optional; Deploy's hooks are left out`, stepId: c.id, field: "deploy", severity: "warning" });
  }
  const mergeSteps = steps.filter((c) => c.merge);
  if (mergeSteps.length && !track.merges) {
    const names = mergeSteps.map((c) => `"${c.id}"`).join(", ");
    error(undefined, "merges", `merges: ${names} ${mergeSteps.length > 1 ? "are merge steps, which need" : "is a merge step, which needs"} the track to merge PRs on its own (merges: true)`);
  }
  if (doneEntry?.after?.length) error(DONE.id, "after", "done: after hooks aren't supported yet");
  problems.push(...(hooks?.problems ?? []));
  // Order and placeholders only once every hook is one of Done's actions.
  if (done && !hooks.problems.length) problems.push(...doneActionProblems(done, track.workspace, steps));
  // `deploy: true` is only an alias now: an optional step, with Deploy's hooks unless it has its own.
  const resolved = steps.map(({ deploy, ...c }) => (deploy ? { ...c, optional: true as const } : c));
  return { track: problems.some((p) => p.severity === "error") ? null : { ...track, steps: resolved, ...(done ? { done } : {}) }, problems };
}

/**
 * The file's shape of a hook session in the server's: `agent: QA` becomes `{ kind: "agent", name: "QA" }`.
 * In a file based on a template, an agent session without a prompt inherits the template's
 * same-named hook prompt on the same step, as a step's prompt does (ADR 0001), so setting a
 * hook agent's agent settings doesn't freeze its prompt.
 */
function hookSession(raw: z.infer<typeof hookSessionSchema>, templateHooks?: readonly PromptedHookSession[]): PromptedHookSession {
  const optional = raw.optional ? { optional: true as const } : {};
  if (raw.script !== undefined) {
    return { kind: "script", name: raw.name ?? raw.script, command: raw.script, ...(raw.minutes !== undefined ? { timeoutMinutes: raw.minutes } : {}), ...optional, ...fileKeys(raw) };
  }
  const name = raw.agent ?? raw.name ?? "";
  const inherited = raw.prompt === undefined ? templateHooks?.find((h) => h.kind === "agent" && h.name === name) : undefined;
  const agentSettings = settingsOf(raw);
  const prompt = raw.prompt ?? (inherited?.kind === "agent" ? inherited.prompt : undefined);
  return { kind: "agent", name, prompt: prompt ?? "", ...(agentSettings ? { agentSettings } : {}), ...(raw.prompt === undefined && prompt !== undefined ? { inherited: true as const } : {}), ...optional };
}

/** A file hook's `in: project` and `confirm: true`, in the names the server's hooks use. */
function fileKeys(raw: { in?: "project"; confirm?: true }): { inProject?: true; confirm?: true } {
  return { ...(raw.in ? { inProject: true as const } : {}), ...(raw.confirm ? { confirm: true as const } : {}) };
}

/** What's wrong with an agent step's own agent settings (decision 8). Unknown values are checked when the agent starts. */
function settingsProblems(c: PromptedStep, error: (stepId: string, field: string, message: string) => void): void {
  const s = c.agentSettings;
  if (!s) return;
  const first = AGENT_SETTING_KEYS.find((k) => s[k] !== undefined)!;
  if (!c.prompt) return error(c.id, first, `${c.id}: only an agent step can set agent settings`);
  if (c.continues !== undefined) return error(c.id, first, `${c.id}: a continues step keeps the agent it continues, so it can't set agent settings`);
  for (const message of agentSettingsProblems(s)) error(c.id, message.split(" ")[0]!, `${c.id}: ${message}`);
}

/** What's wrong with a step's hooks: agents and scripts in `before` run (decision 49, FEAT-365); `after` doesn't yet. */
function hookProblems(
  c: PromptedStep,
  steps: readonly PromptedStep[],
  error: (stepId: string, field: string, message: string) => void,
  warn: (field: string, message: string) => void,
  templateText: (session: PromptedHookSession) => boolean,
): void {
  if (!c.before?.length && !c.after?.length) return;
  // Done's hooks are its actions, taken out of the steps before this (decision 57).
  if (c.id === BACKLOG.id) error(c.id, "before", `${c.id}: Backlog can't have hooks`);
  if (c.after?.length) error(c.id, "after", `${c.id}: after hooks aren't supported yet`);
  const names = new Set<string>();
  (c.before ?? []).forEach((session, i) => {
    const field = `before.${i}`;
    if (session.kind === "script") {
      if (names.has(session.name)) error(c.id, field, `${c.id}: two before sessions are named "${session.name}"`);
      names.add(session.name);
      for (const message of scriptPlaceholderProblems(session.command)) error(c.id, field, `${c.id}: ${message}`);
      return;
    }
    if (!session.name) error(c.id, field, `${c.id}: a before session needs a name (agent: <name>)`);
    else if (names.has(session.name)) error(c.id, field, `${c.id}: two before sessions are named "${session.name}"`);
    names.add(session.name);
    if (!session.prompt) error(c.id, field, `${c.id}: the before session "${session.name}" needs a prompt`);
    for (const p of placeholderProblems(session.prompt, steps, c.id)) {
      const message = `${p.message} (line ${p.line}${p.suggestion ? `; did you mean ${p.suggestion}?` : ""})`;
      // A problem in an inherited prompt is a warning, as for a step's: a plugin update mustn't stop the file loading.
      // The editor writes an inherited hook prompt into the file on save, so the template's own text still only warns.
      if (session.inherited || templateText(session)) warn(field, message);
      else error(c.id, field, message);
    }
  });
}

/**
 * Validates a track definition (parsed YAML). Backlog and Done are added when missing, so
 * a file only has to list its working steps. Throws with a readable message.
 */
export function parseTrack(raw: unknown, options: { template?: PromptedTrack } = {}): PromptedTrack {
  const { track, problems } = checkTrack(raw, options);
  if (!track) throw new Error(problems.filter((p) => p.severity === "error").map((p) => p.message).join("; "));
  return track;
}

/**
 * A file's steps under `steps`, whichever key it used: older files list them under `columns:`.
 * `key` is the one it used (`steps` when it has neither), so problems can name it.
 */
function fileSteps(raw: unknown): { raw: unknown; key: "steps" | "columns"; problem?: TrackProblem } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("columns" in raw)) return { raw, key: "steps" };
  const { columns: steps, ...rest } = raw as Record<string, unknown>;
  if ("steps" in rest) return { raw, key: "steps", problem: { message: "a track lists its steps under steps: or columns:, not both", field: "steps", severity: "error" } };
  return { raw: { ...rest, steps }, key: "columns" };
}

/** Whether the file is a customized track (ADR 0001): it has its template's id, so it fills what it leaves out from it. */
function customizes(raw: unknown, template: PromptedTrack): boolean {
  return (raw as { id?: unknown } | null)?.id === template.id;
}

/**
 * Takes Done's entry out of the file's steps. Only the last entry may be Done; one anywhere else
 * is a problem, and is left out so it isn't reported twice.
 */
function splitDone(raw: unknown, key: string): { raw: unknown; entry?: unknown; problems: TrackProblem[] } {
  const steps = (raw as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps)) return { raw, problems: [] };
  const isDone = (c: unknown) => (c as { id?: unknown } | null)?.id === DONE.id;
  const problems: TrackProblem[] = [];
  steps.forEach((c, i) => {
    if (isDone(c) && i !== steps.length - 1) problems.push({ message: `${key}.${i}: done must be the last step`, stepId: DONE.id, field: "id", severity: "error" });
  });
  const last = steps.at(-1);
  return {
    raw: { ...(raw as object), steps: steps.filter((c) => !isDone(c)) },
    ...(isDone(last) ? { entry: last } : {}),
    problems,
  };
}

/** Done's `before` hooks as Done's actions, with what's wrong with each (decision 57). */
function doneHooks(hooks: readonly DoneHook[]): { actions: DoneAction[]; problems: TrackProblem[] } {
  const problems: TrackProblem[] = [];
  const names = new Set<string>();
  const actions = hooks.flatMap((hook, i): DoneAction[] => {
    const at = (message: string) => problems.push({ message: `done: ${message}`, stepId: DONE.id, field: `before.${i}`, severity: "error" });
    const kinds = [hook.agent, hook.script, hook.builtin].filter((k) => k !== undefined).length;
    if (kinds !== 1) return (at("a before session is an agent, a script or a builtin"), []);
    if (hook.prompt !== undefined && hook.agent === undefined) at("prompt only goes with agent");
    if (hook.minutes !== undefined && hook.script === undefined) at("minutes only go with script");
    if (hook.optional && hook.builtin !== undefined) at("optional only goes with agent or script");
    for (const key of ["in", "confirm"] as const) if (hook[key] !== undefined && hook.script === undefined) at(`${key} only goes with script`);
    const optional = hook.optional ? { optional: true as const } : {};
    if (hook.name !== undefined && hook.agent !== undefined) at("name doesn't go with agent (agent: is the name)");
    if ((hook.local !== undefined || hook.remote !== undefined) && hook.builtin !== "delete-branch") at("local and remote only go with builtin: delete-branch");
    // Names are unique within the list, as for hooks; unnamed built-ins and scripts are told apart by the order rules.
    const named = hook.agent ?? hook.name;
    if (named !== undefined && names.has(named)) at(`two before sessions are named "${named}"`);
    if (named !== undefined) names.add(named);
    const name = hook.name !== undefined ? { name: hook.name } : {};
    const agentSettings = settingsOf(hook);
    if (agentSettings && hook.agent === undefined) at(`${AGENT_SETTING_KEYS.find((k) => hook[k] !== undefined)} only goes with agent`);
    else for (const message of agentSettingsProblems(agentSettings)) at(message);
    if (hook.agent !== undefined) {
      if (!hook.prompt) return (at(`the before session "${hook.agent}" needs a prompt`), []);
      return [{ kind: "agent", name: hook.agent, prompt: hook.prompt, ...(agentSettings ? { agentSettings } : {}), ...optional }];
    }
    if (hook.script !== undefined) return [{ kind: "command", ...name, command: hook.script, timeoutMinutes: hook.minutes ?? DEFAULT_COMMAND_TIMEOUT_MINUTES, ...optional, ...fileKeys(hook) }];
    if (hook.builtin === "delete-branch") return [{ kind: "delete-branch", ...name, local: hook.local ?? true, remote: hook.remote ?? true }];
    return [{ kind: hook.builtin!, ...name }];
  });
  return { actions, problems };
}

/** A file's Done `before` as Done's actions, or null when it doesn't parse or has a mistake. */
export function parseDoneHooks(raw: unknown): DoneAction[] | null {
  const parsed = z.array(doneHookSchema).safeParse(raw);
  if (!parsed.success) return null;
  const { actions, problems } = doneHooks(parsed.data);
  return problems.length ? null : actions;
}

/** One of Done's actions as a `before` hook in a track file: a script's time limit is `minutes`. */
export function doneHook(action: DoneAction): Record<string, unknown> {
  const name = action.name !== undefined ? { name: action.name } : {};
  switch (action.kind) {
    case "agent":
      // `agent:` is the hook's name, so an unnamed one is written with its kind's.
      return { agent: doneActionName(action), prompt: action.prompt, ...action.agentSettings, ...(action.optional ? { optional: true } : {}) };
    case "command":
      return { script: action.command, ...name, minutes: action.timeoutMinutes, ...(action.optional ? { optional: true } : {}), ...(action.inProject ? { in: "project" } : {}), ...(action.confirm ? { confirm: true } : {}) };
    case "delete-branch":
      return { builtin: action.kind, ...name, local: action.local, remote: action.remote };
    default:
      return { builtin: action.kind, ...name };
  }
}

/**
 * A customized track's file over the template it customizes: what the file leaves out comes from
 * the template, its steps included (without their prompts, which are inherited per step), and
 * Done's actions, independently of the steps.
 */
function overTemplate(raw: unknown, template: PromptedTrack): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const file = raw as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...file };
  for (const key of ["name", "key", "description", "workspace", "merges"] as const) {
    if (merged[key] === undefined && template[key] !== undefined) merged[key] = template[key];
  }
  if (merged.steps === undefined) {
    merged.steps = template.steps
      .filter((c) => c.id !== BACKLOG.id && c.id !== DONE.id)
      .map(({ agent: _a, prompt: _p, inherited: _i, before: _b, after: _f, agentSettings, script, ...step }) => ({
        ...step,
        ...agentSettings,
        // A script step (Feature's Run tests) goes back to the file's `script:` and `minutes:`.
        ...(script ? { script: script.command, ...(script.timeoutMinutes !== undefined ? { minutes: script.timeoutMinutes } : {}) } : {}),
      }));
  }
  const steps = merged.steps;
  const listsDone = Array.isArray(steps) && (steps.at(-1) as { id?: unknown; before?: unknown } | undefined)?.before !== undefined;
  if (template.done && Array.isArray(steps) && !listsDone) {
    const last = steps.at(-1) as { id?: unknown } | undefined;
    const entry = { ...(last?.id === DONE.id ? last : { id: DONE.id }), before: template.done.map(doneHook) };
    merged.steps = last?.id === DONE.id ? [...steps.slice(0, -1), entry] : [...steps, entry];
  }
  return merged;
}
