import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { tracksListRpc } from "../shared/rpc.ts";
import { trackSource, type Track, type TrackSource } from "../shared/tracks.ts";
import { queryKeys } from "./hooks.ts";

/**
 * The server's tracks (the starting set's templates plus YAML files) and the templates, without prompts
 * (decision 37). Nothing stands in until the first reply: `loaded` is false until then.
 */
export function useTracks(): TrackSource & { loaded: boolean; errors: { file: string; error: string }[]; templates: readonly Track[] } {
  const list = useRpc(tracksListRpc);
  const query = useQuery({ queryKey: queryKeys.tracks(), queryFn: () => list({}), refetchInterval: 10_000 });
  return useMemo(() => {
    const source = trackSource(query.data?.tracks ?? []);
    return { ...source, loaded: query.data !== undefined, errors: query.data?.errors ?? [], templates: query.data?.templates ?? [] };
  }, [query.data]);
}
