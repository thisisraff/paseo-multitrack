import { useSyncExternalStore } from "react";
import { defaultFolded } from "../shared/step-fold.ts";

/**
 * Which step sections of the compact board are folded: the sections you toggled, else the
 * defaults (decision 31). Kept per track and step, so the same step id in another track is separate.
 */
export function createFoldStore() {
  const overrides = new Map<string, boolean>();
  const listeners = new Set<() => void>();
  // Bumped on every toggle, so `useSyncExternalStore` sees a new snapshot.
  let version = 0;
  const key = (trackId: string, stepId: string) => `${trackId}:${stepId}`;
  const isFolded = (trackId: string, stepId: string, cardCount: number): boolean =>
    overrides.get(key(trackId, stepId)) ?? defaultFolded(stepId, cardCount);
  return {
    isFolded,
    toggle(trackId: string, stepId: string, cardCount: number) {
      overrides.set(key(trackId, stepId), !isFolded(trackId, stepId, cardCount));
      version++;
      listeners.forEach((l) => l());
    },
    version: () => version,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * The app's folds. Module-level rather than component state: on compact layouts the board unmounts
 * while a task or session is open, and the folds should still be there when you come back. Like
 * the new-task draft, it lives as long as the client bundle, so an app reload resets it.
 */
export const folds = createFoldStore();

/** Re-renders on every toggle; read the folds with `folds.isFolded`. */
export function useFolds() {
  useSyncExternalStore(folds.subscribe, folds.version);
  return folds;
}
