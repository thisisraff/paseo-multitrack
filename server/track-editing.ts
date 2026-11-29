import { parse } from "yaml";
import { blankDraft, checkDraft, copyDraft, draftOf, keyFromName, newTrackId, strandedSteps, type TrackDefinition, type TrackDraft } from "../shared/track-draft.ts";
import { errorMessage } from "../shared/errors.ts";
import { checkTrack } from "../shared/track-schema.ts";
import { findTemplate, TEMPLATES, templateHooks, templatePrompts } from "./templates.ts";
import { BACKLOG, DONE, type PromptedTrack } from "../shared/tracks.ts";
import type { Store } from "./store.ts";
import { writeTrackFile } from "./track-file.ts";
import type { TrackRegistry } from "./tracks-registry.ts";
import type { AgentGateway, Workflow } from "./workflow.ts";

// The track editor's server side: what it reads, and (later) saving and deleting. Kept out of
// index.server.ts so it can be tested with the in-memory Store.

export type EditorDefinition = TrackDefinition & { taskCounts: Record<string, number>; lastTaskNumber: number | null; runningAgents: number };

/** The track's definition with its tasks counted per step, and its running agents (what a delete stops). Throws for an unknown track. */
export function trackDefinition(registry: TrackRegistry, store: Store, trackId: string): EditorDefinition {
  const definition = registry.definition(trackId);
  if (!definition) throw new Error(`Unknown track: ${trackId}`);
  return { ...definition, taskCounts: store.stepCounts(trackId), lastTaskNumber: store.lastTaskNumber(trackId), runningAgents: store.runningAgentIds(trackId).length };
}

export interface EditingContext {
  registry: TrackRegistry;
  store: Store;
  workflow: Workflow;
  gateway: AgentGateway;
}

/** Where a removed step's tasks go when a save strands them (decision 40). */
export interface StrandedMove {
  from: string;
  to: string;
}

export type SaveResult = { definition: EditorDefinition } | { conflict: EditorDefinition } | { stranded: { stepId: string; count: number }[] };

/** Where a new track starts (decision 55): blank, a template, or a copy of one of your tracks. */
export type NewTrackFrom = { kind: "blank" } | { kind: "template"; templateId: string } | { kind: "copy"; trackId: string };

/**
 * A new track as an unsaved draft for the editor (decision 55): nothing is written before Save.
 * Its id and key come from its name, except that a template whose id no track has gives the
 * track its own id and key (re-adding a deleted Feature makes `feature` again, with FEAT keys).
 */
export function newTrack(registry: TrackRegistry, input: { name: string; from: NewTrackFrom }): EditorDefinition {
  const { name, from } = input;
  const ids = { taken: registry.takenIds(), templateIds: TEMPLATES.map((t) => t.id) };
  let draft: TrackDraft;
  let template: PromptedTrack | undefined;
  if (from.kind === "blank") {
    draft = blankDraft(newTrackId(name, ids), name, keyFromName(name));
  } else if (from.kind === "template") {
    template = findTemplate(from.templateId);
    if (!template) throw new Error(`This plugin has no template "${from.templateId}".`);
    const id = newTrackId(name, { ...ids, template: template.id });
    const key = id === template.id && template.key ? template.key : keyFromName(name);
    draft = copyDraft(draftOf({ ...template, source: "builtin", template: template.id }), id, name, key);
  } else {
    const source = registry.definition(from.trackId);
    if (!source) throw new Error(`Unknown track: ${from.trackId}`);
    if (source.fileError) throw new Error(`${source.file} didn't load (${source.fileError}). Fix it before copying the track.`);
    template = registry.templateOf(from.trackId);
    draft = copyDraft(source.draft, newTrackId(name, ids), name, keyFromName(name));
  }
  return {
    draft,
    source: template ? "customized" : "file",
    file: null,
    token: "none",
    fileError: null,
    template: template ? { id: template.id, name: template.name } : null,
    templatePrompts: templatePrompts(template),
    templateHooks: templateHooks(template),
    taskCounts: {},
    lastTaskNumber: null,
    runningAgents: 0,
  };
}

/** The template the draft is based on: its track's, or for a new track the one its draft names. */
function draftTemplate(registry: TrackRegistry, draft: TrackDraft): PromptedTrack | undefined {
  if (registry.find(draft.id)) return registry.templateOf(draft.id);
  if (draft.template === undefined) return undefined;
  const template = findTemplate(draft.template);
  if (!template) throw new Error(`This plugin has no template "${draft.template}".`);
  return template;
}

/** What Save would write for `draft`: the track's file with the draft applied (the YAML tab shows this). An unsaved copy starts from `copyOf`'s file, as Save does. */
export function renderTrack(registry: TrackRegistry, draft: TrackDraft, copyOf?: string): string {
  return writeTrackFile(registry.fileText(draft.id) ?? (copyOf ? registry.fileText(copyOf) : null), draft, draftTemplate(registry, draft));
}

/**
 * Saves the editor's draft to its track file (decision 41). The written text is checked with the
 * same rules as loading a file, and a file changed since `token` is a conflict, not an error.
 * `create`: the draft is a new track (decision 55), whose id must still be free; `copyOf`: the track it copies.
 */
export async function saveTrack(
  ctx: EditingContext,
  input: { draft: TrackDraft; token: string; moves: StrandedMove[]; stopRunning: boolean; create?: boolean; copyOf?: string },
): Promise<SaveResult> {
  const { registry, store } = ctx;
  const { draft, token } = input;
  if (input.create) return createTrack(ctx, draft, input.copyOf);
  const current = registry.definition(draft.id);
  if (!current) throw new Error(`Unknown track: ${draft.id}`);
  if (current.fileError) throw new Error(`${current.file} didn't load (${current.fileError}). Fix it by hand first.`);
  if (current.token !== token) return { conflict: trackDefinition(registry, store, draft.id) };

  const template = registry.templateOf(draft.id);
  const text = writeTrackFile(registry.fileText(draft.id), draft, template);
  const { track, problems } = checkTrack(parse(text), { template });
  if (!track) throw new Error(problems.filter((p) => p.severity === "error").map((p) => p.message).join("; "));

  // Counted now, not when the editor opened: a task may have reached a removed step since.
  const stranded = strandedSteps(draft, store.stepCounts(draft.id));
  for (const move of input.moves) {
    if (!track.steps.some((c) => c.id === move.to)) throw new Error(`${move.to} isn't a step of ${track.name}, so tasks can't move there.`);
  }
  const unplaced = stranded.filter((s) => !input.moves.some((m) => m.from === s.stepId));
  if (unplaced.length > 0) return { stranded: unplaced };

  if (registry.write(draft.id, text, token) === "conflict") return { conflict: trackDefinition(registry, store, draft.id) };
  await moveStranded(ctx, draft.id, input.moves.filter((m) => stranded.some((s) => s.stepId === m.from)), input.stopRunning);
  return { definition: trackDefinition(registry, store, draft.id) };
}

/**
 * Writes a new track's file. Its id must be free, and may be a template's id only when the track
 * is based on that template; otherwise the new file would quietly customize a built-in. A copy
 * starts from the original's file, so the hooks it defines (which the draft shows without their
 * prompts) and its comments come along.
 */
async function createTrack(ctx: EditingContext, draft: TrackDraft, copyOf?: string): Promise<SaveResult> {
  const { registry, store } = ctx;
  if (registry.find(draft.id) || registry.filePath(draft.id)) throw new Error(`There's already a track with the id "${draft.id}". Pick another name.`);
  if (TEMPLATES.some((t) => t.id === draft.id) && draft.template !== draft.id) throw new Error(`"${draft.id}" is a template's id, so only a track based on that template can have it. Pick another name.`);
  const template = draftTemplate(registry, draft);
  const text = writeTrackFile(copyOf ? registry.fileText(copyOf) : null, draft, template);
  const { track, problems } = checkTrack(parse(text), { template });
  if (!track) throw new Error(problems.filter((p) => p.severity === "error").map((p) => p.message).join("; "));
  if (registry.write(draft.id, text, "none") === "conflict") throw new Error(`There's already a track with the id "${draft.id}". Pick another name.`);
  return { definition: trackDefinition(registry, store, draft.id) };
}

export type DeleteResult = { deleted: { tasks: number; agents: number } } | { conflict: EditorDefinition };

/**
 * Deletes a track (decision 55), moving every task to `targetTrackId`: to the step with the same
 * id there, else its Backlog, and Done stays Done. Agents, scripts and hooks running for the track's tasks are stopped.
 * Everything that could refuse is checked before anything moves, and the file goes only after the
 * last move, so a failure leaves the track on the board with whatever tasks it still has.
 */
export async function deleteTrack(ctx: EditingContext, input: { trackId: string; token: string; targetTrackId: string }): Promise<DeleteResult> {
  const { registry, store, workflow, gateway } = ctx;
  const { trackId, token, targetTrackId } = input;
  const current = registry.definition(trackId);
  if (!current) throw new Error(`Unknown track: ${trackId}`);
  if (current.fileError) throw new Error(`${current.file} didn't load (${current.fileError}). Fix or remove it by hand.`);
  if (registry.list().length <= 1) throw new Error(`${current.draft.name} is your last track, so it can't be deleted.`);
  const target = registry.find(targetTrackId);
  if (!target || target.id === trackId) throw new Error(`Pick another track to take ${current.draft.name}'s tasks.`);
  if (current.token !== token) return { conflict: trackDefinition(registry, store, trackId) };
  const taskIds = store.taskIdsOn(trackId);
  for (const id of taskIds) {
    try {
      store.assertNoProjectRun(id);
    } catch (err) {
      throw new Error(`${store.getTask(id).key}: ${errorMessage(err)} Then delete the track.`);
    }
  }

  const agents = store.runningAgentIds(trackId);
  const steps = registry.find(trackId)?.steps ?? [];
  await Promise.all(
    agents.map((id) =>
      gateway.stop(id).catch((err) => {
        const agent = store.agent(id);
        if (!agent) return;
        const name = agent.hook ?? steps.find((c) => c.id === agent.stepId)?.name ?? agent.stepId;
        store.note(agent.taskId, "automation", `Couldn't stop the ${name} agent: ${errorMessage(err)}; stop it in its session`);
      }),
    ),
  );
  // Not Workflow.move: a Done task isn't entering Done again, so it gets no new snapshot or cleanup.
  for (const id of taskIds) {
    const task = store.getTask(id);
    const stepId = target.steps.some((c) => c.id === task.stepId) ? task.stepId : BACKLOG.id;
    // The move drops the task's runs and its feedback waiting on hooks: they stop, with a note, as on any move. Done keeps its list.
    if (task.stepId !== DONE.id) await workflow.leaving(gateway, id);
    store.moveTask(id, stepId, "you", target.id, { reason: "track deleted", evenIfArchived: true });
  }
  if (registry.delete(trackId, token) === "conflict") return { conflict: trackDefinition(registry, store, trackId) };
  return { deleted: { tasks: taskIds.length, agents: agents.length } };
}

/** The draft's prompt for a step or a Done agent action, rendered for the task as the workflow would send it now (a prompt preview). */
export async function previewTrack(
  ctx: EditingContext,
  input: { draft: TrackDraft; target: { stepId: string; hook?: number } | { doneAction: number }; taskId: string; /** Marks the filled values (`promptParts`). */ mark?: boolean },
): Promise<string> {
  const { draft, target, taskId, mark = false } = input;
  const task = ctx.store.getTask(taskId);
  if (task.trackId !== draft.id) throw new Error(`${task.key} isn't on this track.`);
  const template = draftTemplate(ctx.registry, draft);
  const { track, problems } = checkDraft(draft, templatePrompts(template), templateHooks(template));
  if (!track) throw new Error(`Fix the track first: ${problems.filter((p) => p.severity === "error").map((p) => p.message).join("; ")}`);
  return ctx.workflow.previewPrompt(ctx.gateway, taskId, track, target, mark);
}

/**
 * Moves the tasks of removed steps to their targets, like a manual move (decision 40): recorded
 * on each timeline, without the target's automation, and keeping the workspace on a move to Done.
 * One task failing to move doesn't stop the others; its timeline says why.
 */
async function moveStranded(ctx: EditingContext, trackId: string, moves: readonly StrandedMove[], stopRunning: boolean): Promise<void> {
  for (const { from, to } of moves) {
    for (const taskId of ctx.store.taskIdsIn(trackId, from)) {
      try {
        await ctx.workflow.move(ctx.gateway, taskId, to, { stopRunning, runAutomation: false, doneActions: false });
      } catch (err) {
        ctx.store.note(taskId, "automation", `Couldn't move this task out of ${from}, which its track no longer has: ${errorMessage(err)}`);
      }
    }
  }
}

/**
 * "Reset to built-in" for a customized track: deletes its file, so the built-in applies again.
 * Tasks in steps only the file had need a target step on the built-in, as for a save.
 */
export async function resetTrack(ctx: EditingContext, input: { trackId: string; token: string; moves: StrandedMove[]; stopRunning: boolean }): Promise<SaveResult> {
  const { registry, store } = ctx;
  const { trackId, token } = input;
  const current = registry.definition(trackId);
  const builtin = registry.templateOf(trackId);
  if (!current || !builtin || !current.file) throw new Error(`${current?.draft.name ?? trackId} isn't a customized built-in, so there's nothing to reset.`);
  if (current.token !== token) return { conflict: trackDefinition(registry, store, trackId) };
  const target = draftOf(builtin);
  const stranded = strandedSteps(target, store.stepCounts(trackId));
  for (const move of input.moves) {
    if (!builtin.steps.some((c) => c.id === move.to)) throw new Error(`${move.to} isn't a step of ${builtin.name}, so tasks can't move there.`);
  }
  const unplaced = stranded.filter((s) => !input.moves.some((m) => m.from === s.stepId));
  if (unplaced.length > 0) return { stranded: unplaced };
  if (registry.remove(trackId, token) === "conflict") return { conflict: trackDefinition(registry, store, trackId) };
  await moveStranded(ctx, trackId, input.moves.filter((m) => stranded.some((s) => s.stepId === m.from)), input.stopRunning);
  return { definition: trackDefinition(registry, store, trackId) };
}
