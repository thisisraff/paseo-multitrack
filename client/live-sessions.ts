import { useSyncExternalStore } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { sessionsLiveRpc, type LiveSessionView } from "../shared/rpc.ts";

/** The first round waits for the app to settle after starting; no composer or sidebar row needs it that early. */
const FIRST_SYNC_MS = 3_000;
/** The round runs on every client, phones included, so it stays slow and its answer slim (`sessions.live`). */
const SYNC_MS = 15_000;

/**
 * The tracked live sessions (`sessions.live`), fetched once per round for the composer chips and the sidebar
 * badges alike (decision 22). A failed round keeps the last list; subscribers hear only of a changed answer,
 * so a quiet round re-renders no sidebar row.
 */
export function createLiveSessionsFeed() {
  let sessions: readonly LiveSessionView[] = [];
  let seen = "[]";
  const listeners = new Set<() => void>();
  let rpc: Pick<PluginClientContext, "rpc">["rpc"] | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The call of the round in flight: a round of a stopped feed doesn't hold up the restarted one.
  let fetching: Pick<PluginClientContext, "rpc">["rpc"] | null = null;
  // A refresh that lands mid-round asks for one more round: the answer in flight may predate the change.
  let again = false;

  async function round() {
    clearTimeout(timer);
    if (!rpc) return;
    if (fetching === rpc) {
      again = true;
      return;
    }
    const call = rpc;
    fetching = call;
    try {
      const answer = (await call(sessionsLiveRpc, {})).sessions;
      const text = JSON.stringify(answer);
      if (rpc === call && text !== seen) {
        seen = text;
        sessions = answer;
        listeners.forEach((l) => l());
      }
    } catch {
      // The daemon may be restarting; the next round tries again.
    }
    if (fetching === call) fetching = null;
    if (rpc !== call) return;
    if (again) {
      again = false;
      void round();
    } else timer = setTimeout(round, SYNC_MS);
  }

  return {
    start(client: Pick<PluginClientContext, "rpc">): () => void {
      rpc = client.rpc.bind(client);
      again = false;
      timer = setTimeout(round, FIRST_SYNC_MS);
      return () => {
        rpc = null;
        clearTimeout(timer);
      };
    },
    refresh: () => void round(),
    get: () => sessions,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The client's feed, started by `contribute()`. Refreshed by the app's own actions too (`useRefreshAll`). */
export const liveSessions = createLiveSessionsFeed();

export function useLiveSessions(): readonly LiveSessionView[] {
  return useSyncExternalStore(liveSessions.subscribe, liveSessions.get);
}
