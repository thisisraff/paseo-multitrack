import { useSyncExternalStore } from "react";

/** The Tasks page's search query (decision 42). */
export function createSearchQueryStore() {
  let query = "";
  const listeners = new Set<() => void>();
  return {
    get: () => query,
    set(next: string) {
      if (next === query) return;
      query = next;
      listeners.forEach((l) => l());
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * The app's query. Module-level rather than component state, like the folds: on compact layouts
 * the board unmounts while a match is open, and the search should still be there when you come
 * back. It lives as long as the client bundle, so an app reload clears it.
 */
export const searchQuery = createSearchQueryStore();

export function useSearchQuery(): string {
  return useSyncExternalStore(searchQuery.subscribe, searchQuery.get);
}
