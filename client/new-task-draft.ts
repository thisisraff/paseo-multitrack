import { useSyncExternalStore } from "react";
import type { AgentSettings } from "../shared/agent-settings.ts";

/** The New Task form's work in progress. */
export interface NewTaskDraft {
  /** `drf_…`: files attached before the task exists wait under this id (server `uploads/drafts/<id>`). */
  id: string;
  title: string;
  description: string;
  /** With Create and start: added after the first step's prompt. */
  append: string;
  trackId: string;
  projectPath: string | null;
  /** New follow-up: the task the new one is a follow-up of, recorded as its origin. */
  originTaskId: string | null;
  /** The All steps pick: the new task's task-wide agent settings. */
  models?: AgentSettings;
  /** The step picks: step agent settings by agent step of the picked track. */
  stepModels?: Record<string, AgentSettings>;
  /** Expand: full page instead of the side pane. */
  expanded: boolean;
  /** The board was showing it when last seen, so coming back reopens the pane. */
  open: boolean;
}

/** Files attached before the task exists wait under this id, and move to the task when it's created. */
export function newDraftId(): string {
  let id = "drf_";
  for (let i = 0; i < 16; i++) id += "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)];
  return id;
}

/** The single draft in progress, kept in memory so it outlives the board surface (not an app reload). */
export function createNewTaskDraftStore(newId: () => string = newDraftId) {
  let draft: NewTaskDraft | null = null;
  // Create and start's checkbox: remembered across drafts, off again after a reload (decision 66).
  let startNow = false;
  // The text New follow-up put in, so an unedited follow-up draft doesn't count as something you wrote.
  let seeded = { title: "", description: "" };
  const listeners = new Set<() => void>();
  const set = (next: NewTaskDraft | null) => {
    draft = next;
    listeners.forEach((l) => l());
  };
  return {
    current: () => draft,
    startNow: () => startNow,
    setStartNow(on: boolean) {
      startNow = on;
      listeners.forEach((l) => l());
    },
    /** New task: reopens the draft in progress (keeping its own track), or starts one with these defaults. */
    open(defaults: { trackId: string; projectPath: string | null }): NewTaskDraft {
      if (!draft) seeded = { title: "", description: "" };
      const next = draft ? { ...draft, open: true } : { id: newId(), title: "", description: "", append: "", ...defaults, originTaskId: null, expanded: false, open: true };
      set(next);
      return next;
    },
    /**
     * New follow-up: a new open draft with these fields in place of the one in progress. Returns the replaced
     * draft's id, so its files can be discarded.
     */
    seed(fields: Pick<NewTaskDraft, "title" | "description" | "trackId" | "projectPath" | "originTaskId">): { replaced: string | null } {
      const replaced = draft?.id ?? null;
      seeded = { title: fields.title, description: fields.description };
      set({ id: newId(), append: "", ...fields, expanded: false, open: true });
      return { replaced };
    },
    /** Whether replacing the draft would lose text you wrote (its files aren't known here). */
    hasContent(): boolean {
      return Boolean(draft && (draft.title.trim() !== seeded.title.trim() || draft.description.trim() !== seeded.description.trim() || draft.append.trim() !== ""));
    },
    /** Typing, picking a track or project, Expand/Collapse. Does nothing without a draft. */
    update(patch: Partial<Omit<NewTaskDraft, "id" | "open" | "originTaskId">>) {
      if (!draft) return;
      // Step picks name the old track's steps, so another track starts without them.
      const { stepModels: _dropped, ...kept } = draft;
      set({ ...(patch.trackId !== undefined && patch.trackId !== draft.trackId ? kept : draft), ...patch });
    },
    /** The pane closed some other way (a task card opened, etc.): the draft is kept. */
    hide() {
      if (draft?.open) set({ ...draft, open: false });
    },
    /** Create succeeded or Cancel. Does nothing if `id` is no longer the current draft. */
    end(id: string) {
      if (draft?.id === id) set(null);
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The app's draft. Lives as long as the plugin's client bundle, so a reload drops it. */
export const newTaskDraft = createNewTaskDraftStore();

/** Reads part of the draft; select narrowly so typing doesn't re-render what doesn't show the text. */
export function useNewTaskDraft<T>(select: (draft: NewTaskDraft | null) => T): T {
  return useSyncExternalStore(newTaskDraft.subscribe, () => select(newTaskDraft.current()));
}
