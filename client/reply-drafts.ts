import { useSyncExternalStore } from "react";
import type { Answer } from "../shared/reply.ts";

/**
 * Replies in progress, per task, for the questions they answer (`fingerprint`). Kept in memory so they
 * outlive refreshes and a switch between the board's detail and the Task panel, not an app reload.
 */
export function createReplyDrafts() {
  const drafts = new Map<string, { fingerprint: string; answers: Answer[] }>();
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((l) => l());
  return {
    /** The task's draft for these questions. Once its questions changed, its old draft is dropped. */
    get(taskId: string, fingerprint: string): Answer[] | null {
      const draft = drafts.get(taskId);
      if (draft && draft.fingerprint !== fingerprint) drafts.delete(taskId);
      return draft?.fingerprint === fingerprint ? draft.answers : null;
    },
    set(taskId: string, fingerprint: string, answers: Answer[]) {
      drafts.set(taskId, { fingerprint, answers });
      changed();
    },
    clear(taskId: string) {
      if (drafts.delete(taskId)) changed();
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The app's drafts. Live as long as the plugin's client bundle. */
export const replyDrafts = createReplyDrafts();

/** The task's draft for these questions, or null; re-renders when any draft changes. */
export function useReplyDraft(taskId: string, fingerprint: string): Answer[] | null {
  return useSyncExternalStore(replyDrafts.subscribe, () => replyDrafts.get(taskId, fingerprint));
}
