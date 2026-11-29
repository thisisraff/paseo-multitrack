import { BACKLOG, DONE } from "./tracks.ts";
import type { DraftStep, ProblemPlace, TrackDraft } from "./track-draft.ts";

// What the track editor's flow band and run order show (CONTEXT.md: Flow band, Run order), and what
// it selects. Pure, so the rules are tested without the UI.

/** An arc under the flow band. Indexes count Backlog as 0. */
export interface FlowArc {
  from: number;
  to: number;
  fromId: string;
  toId: string;
  /** "sent-back": a route or Request changes to this step or an earlier one (dashed). "skip": forward past the next step (solid). */
  kind: "sent-back" | "skip";
  label: string;
}

/**
 * Every route that doesn't go to the next step, and every Request changes. A step that continues
 * another's session draws none: its Session row says so. Targets that aren't steps are left out
 * (they show as problems).
 */
export function trackArcs(steps: readonly DraftStep[]): FlowArc[] {
  const board = [BACKLOG, ...steps, DONE];
  const at = (id: string) => board.findIndex((c) => c.id === id);
  const arcs: FlowArc[] = [];
  const add = (from: number, toId: string, what: string) => {
    const to = at(toId);
    if (to < 0 || to === from + 1) return;
    arcs.push({ from, to, fromId: board[from]!.id, toId, kind: to <= from ? "sent-back" : "skip", label: `${board[from]!.name} → ${board[to]!.name} · ${what}` });
  };
  board.forEach((c, i) => {
    const step = c as DraftStep;
    for (const [kind, target] of Object.entries(step.routes ?? {})) add(i, target, kind);
    if (step.changes) add(i, step.changes, "changes");
  });
  return arcs;
}

export type MovesOn = "→ automatic" | "✋ you approve" | "⌘ runs a command" | "⇄ merges the PR" | "waits for you";

/** What a step's card in the flow band shows. */
export interface FlowCard {
  stepId: string;
  name: string;
  kind: "agent" | "script" | "merge" | "human";
  movesOn: MovesOn;
  hooks: number;
  optional: boolean;
}

export function flowCard(step: DraftStep): FlowCard {
  const kind = step.merge ? "merge" : step.script ? "script" : step.agent ? "agent" : "human";
  const movesOn: MovesOn = kind === "merge" ? "⇄ merges the PR" : kind === "script" ? "⌘ runs a command" : kind === "human" ? "waits for you" : step.exit === "approve" ? "✋ you approve" : "→ automatic";
  return { stepId: step.id, name: step.name, kind, movesOn, hooks: step.before?.length ?? 0, optional: !!step.optional };
}

/** Under Done in the flow band: the snapshot (worktree tracks) and how many actions follow. */
export function doneSummary(draft: TrackDraft): string {
  const actions = draft.done.length === 1 ? "1 action" : `${draft.done.length} actions`;
  return draft.workspace === "worktree" ? `Snapshot · ${actions}` : actions;
}

/** One item of a run order. A hook's or action's `rowId` is its draft row id. */
export type RunItem =
  | { kind: "hook"; index: number; rowId: string }
  | { kind: "own"; label: "Prompt" | "Command" | "Merge" | "You" }
  | { kind: "snapshot" }
  | { kind: "action"; index: number; rowId: string };

/** A step's hooks, then its own work; Done's Snapshot (worktree tracks only, always first), then its actions. */
export function runOrder(draft: TrackDraft, stepId: string): RunItem[] {
  if (stepId === DONE.id) {
    const actions = draft.done.map((a, index): RunItem => ({ kind: "action", index, rowId: a.rowId ?? `done:${index}` }));
    return draft.workspace === "worktree" ? [{ kind: "snapshot" }, ...actions] : actions;
  }
  const step = draft.steps.find((c) => c.id === stepId);
  if (!step) return [];
  const hooks = (step.before ?? []).map((h, index): RunItem => ({ kind: "hook", index, rowId: h.rowId ?? `${stepId}:${index}` }));
  return [...hooks, { kind: "own", label: step.merge ? "Merge" : step.script ? "Command" : step.agent ? "Prompt" : "You" }];
}

/** What's selected in the editor: a step (or Done) and one item of its run order: a row id, "own" or "snapshot". */
export interface ItemSelection {
  stepId: string;
  item: string;
}

/** The key a run order item is selected by: its row id, "own" or "snapshot". */
export const itemKey = (item: RunItem) => (item.kind === "own" ? "own" : item.kind === "snapshot" ? "snapshot" : item.rowId);

/** Picking a step selects its own work; picking Done, its first action (Snapshot when there's none). */
export function defaultItem(draft: TrackDraft, stepId: string): ItemSelection {
  if (stepId !== DONE.id) return { stepId, item: "own" };
  const items = runOrder(draft, stepId);
  const first = items.find((i) => i.kind === "action") ?? items[0];
  return { stepId, item: first ? itemKey(first) : "own" };
}

/** Where the editor opens: the first step's own work, or Done on a track without steps. */
export function firstSelection(draft: TrackDraft): ItemSelection {
  return defaultItem(draft, draft.steps[0]?.id ?? DONE.id);
}

/** What a problem link selects: the step and the hook or action the problem is on, or Track settings. */
export function selectionFor(place: ProblemPlace, draft: TrackDraft): ItemSelection | "settings" {
  if (place.kind === "settings") return "settings";
  if (place.kind === "step") return { stepId: place.stepId, item: "own" };
  const stepId = place.kind === "done" ? DONE.id : place.stepId;
  const index = place.index;
  const row = index === undefined ? undefined : runOrder(draft, stepId).find((i) => (i.kind === "hook" || i.kind === "action") && i.index === index);
  return row ? { stepId, item: itemKey(row) } : defaultItem(draft, stepId);
}

/** The selection after an edit: kept while its item exists, else its step's default, else the first step. */
export function keepSelection(draft: TrackDraft, selection: ItemSelection): ItemSelection {
  const items = runOrder(draft, selection.stepId);
  if (items.length === 0 && selection.stepId !== DONE.id) return firstSelection(draft);
  return items.some((i) => itemKey(i) === selection.item) ? selection : defaultItem(draft, selection.stepId);
}
