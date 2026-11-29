import { useSyncExternalStore } from "react";
import type { AttachmentOwner } from "../shared/rpc.ts";

const keyOf = (owner: AttachmentOwner) => `${owner.kind}:${owner.id}`;

/**
 * Uploads still running, per owner. Create and Save wait on it: a file still uploading when the
 * draft is adopted or the edit is saved would miss the task, or its reference would land in an
 * editor that has closed. Kept outside any component, because the editor and the attachment list
 * each upload on their own and the form can unmount and come back while an upload runs.
 */
export function createPendingUploads() {
  const counts = new Map<string, number>();
  const listeners = new Set<() => void>();
  const bump = (key: string, by: number) => {
    const next = (counts.get(key) ?? 0) + by;
    if (next > 0) counts.set(key, next);
    else counts.delete(key);
    listeners.forEach((l) => l());
  };
  return {
    /** Marks one upload as running; call the returned function once it's done, whatever the outcome. */
    start(owner: AttachmentOwner): () => void {
      const key = keyOf(owner);
      let done = false;
      bump(key, 1);
      return () => {
        if (done) return;
        done = true;
        bump(key, -1);
      };
    },
    count: (owner: AttachmentOwner) => counts.get(keyOf(owner)) ?? 0,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The app's pending uploads. */
export const pendingUploads = createPendingUploads();

/** Whether a file is still uploading to `owner` (until its reference is in the text, for the editor). */
export function useUploading(owner: AttachmentOwner): boolean {
  return useSyncExternalStore(pendingUploads.subscribe, () => pendingUploads.count(owner) > 0);
}
