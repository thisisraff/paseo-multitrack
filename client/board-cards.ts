import { useRpc } from "@getpaseo/plugin/client";
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { boardSettledRpc, type CardView, type SettledQuery } from "../shared/rpc.ts";
import { queryKeys, useBoard } from "./hooks.ts";

/**
 * Every card the Tasks page shows (decision 33): the poll's live tasks, and the settled ones (CONTEXT.md) the
 * board shows, fetched when shown rather than polled: each track's newest Done with Show done, the rest of a
 * track's Done for each track in `doneOpen`, and the archived ones with Show archived. Each fetch runs once per
 * `settledVersion`, so a poll whose counts changed fetches again and your own actions do through `useRefreshAll`.
 * A card that leaves the poll (it reached Done or the archive) stays, as it last was, until the fetches have
 * caught up, so a move never blinks it off the board.
 */
export function useBoardCards({ showDone, showArchived, doneOpen }: { showDone: boolean; showArchived: boolean; doneOpen: ReadonlySet<string> }) {
  const board = useBoard();
  const get = useRpc(boardSettledRpc);
  const version = board.data?.settledVersion;
  const wanted: SettledQuery[] = [
    ...(showDone ? [{ kind: "done" } as const, ...[...doneOpen].map((trackId) => ({ kind: "done", trackId }) as const)] : []),
    ...(showArchived ? [{ kind: "archived" } as const] : []),
  ];
  const client = useQueryClient();
  const settled = useQueries({
    queries: wanted.map((query) => ({
      queryKey: queryKeys.settled(query, version ?? ""),
      queryFn: () => get(query),
      enabled: version !== undefined,
      // The last version's cards stay until this one's are in. Each version is its own query, so they come from the cache.
      placeholderData: () => newestSettled(client, query),
    })),
  });
  // Not caught up: a list still shows another version's cards, or none yet.
  const behind = settled.some((q) => q.isPlaceholderData || q.isPending);

  const last = useRef<{ poll: readonly CardView[]; version: string | undefined; carried: ReadonlyMap<string, CardView> }>({ poll: [], version: undefined, carried: new Map() });
  const poll = board.data?.tasks;
  if (poll && poll !== last.current.poll) {
    const carried = new Map(last.current.carried);
    // A deleted live task leaves the version as it was, so it goes at once.
    if (version !== last.current.version) {
      const now = new Set(poll.map((t) => t.id));
      for (const t of last.current.poll) if (!now.has(t.id)) carried.set(t.id, t);
    }
    last.current = { poll, version, carried };
  }
  if (!behind && last.current.carried.size > 0) last.current = { ...last.current, carried: new Map() };

  const cards = mergeCards([poll ?? [], [...last.current.carried.values()], ...settled.map((q) => q.data?.tasks ?? [])]);
  return { cards, settled: board.data?.settled ?? [], data: board.data, isPending: board.isPending, error: board.error ?? settled.find((q) => q.error)?.error ?? null };
}

/** The newest cards cached for `query`, at any settled version. */
function newestSettled(client: QueryClient, query: SettledQuery): { tasks: CardView[] } | undefined {
  const prefix = JSON.stringify(queryKeys.settled(query, "").slice(0, -1));
  const cached = client
    .getQueryCache()
    .findAll({ predicate: (q) => q.state.data !== undefined && JSON.stringify(q.queryKey.slice(0, -1)) === prefix })
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  return cached[0]?.state.data as { tasks: CardView[] } | undefined;
}

/** The lists' cards, each task once, from the first list holding it: the poll's is the freshest. */
function mergeCards(lists: readonly (readonly CardView[])[]): CardView[] {
  const seen = new Set<string>();
  const out: CardView[] = [];
  for (const list of lists) {
    for (const t of list) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      out.push(t);
    }
  }
  return out;
}
