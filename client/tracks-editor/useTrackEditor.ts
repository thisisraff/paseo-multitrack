import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { z } from "zod";
import { tracksGetRpc, tracksResetRpc, tracksSaveRpc } from "../../shared/rpc.ts";
import { checkDraft, keyFromName, newTrackId, sameDraft, setTrackField, strandedSteps, withoutRowIds, withRowIds, type TrackDraft } from "../../shared/track-draft.ts";
import { queryKeys, useRefreshAll } from "../hooks.ts";
import { useTracks } from "../tracks.ts";

export type Definition = z.output<typeof tracksGetRpc.output>["definition"];
export type Stranded = { stepId: string; count: number }[];
type Moves = { from: string; to: string }[];
/** A new track from `tracks.new`, not saved yet (decision 55). */
/** `copyOf`: the track a copy was made from, whose file Save starts from. */
export type FreshTrack = { definition: Definition; dir: string; copyOf?: string };
/** What the editor shows: a track, or a new track's unsaved draft. */
export type EditorSelection = { trackId: string } | { fresh: FreshTrack };
/**
 * A save or a reset waiting for targets for the tasks it would strand (decision 40), or a save that turns on
 * merging on its own (`turnsOnMerging`), which you confirm even with nothing stranded.
 */
export type PendingTargets = { action: "save" | "reset"; stranded: Stranded; turnsOnMerging?: boolean };

/** Re-read while open, so an edit by hand shows without a reload (decision 41). */
const DEFINITION_POLL_MS = 3000;

/** One track's full definition, prompts included. Only the editor fetches it (decision 41). */
export function useTrackDefinition(trackId: string, enabled = true) {
  const get = useRpc(tracksGetRpc);
  return useQuery({ queryKey: queryKeys.trackDefinition(trackId), queryFn: () => get({ trackId }), refetchInterval: DEFINITION_POLL_MS, enabled });
}

/**
 * The editor's draft of one track. With no unsaved edits it follows the file quietly when it
 * changes on disk; with unsaved edits a new file is a conflict to resolve (decision 41). A new
 * track's draft has no file to follow, and it's unsaved until Save creates it (decision 55).
 */
export function useTrackEditor(selection: EditorSelection, onCreated: (trackId: string) => void = () => {}) {
  const fresh = "fresh" in selection ? selection.fresh : null;
  const query = useTrackDefinition(fresh ? fresh.definition.draft.id : (selection as { trackId: string }).trackId, !fresh);
  const tracks = useTracks();
  const client = useQueryClient();
  const refresh = useRefreshAll();
  const save = useRpc(tracksSaveRpc);
  const reset = useRpc(tracksResetRpc);
  const incoming = query.data?.definition;
  const [state, setState] = useState<{ base: Definition; draft: TrackDraft } | null>(fresh ? { base: fresh.definition, draft: withRowIds(fresh.definition.draft) } : null);
  const [pending, setPending] = useState<PendingTargets | null>(null);
  const trackId = state?.draft.id ?? "";
  const dirty = !!fresh || (!!state && !sameDraft(state.draft, state.base.draft));

  useEffect(() => {
    if (!incoming) return;
    setState((s) => {
      if (!s || (incoming.token !== s.base.token && sameDraft(s.draft, s.base.draft))) return { base: incoming, draft: withRowIds(incoming.draft) };
      // Same file: take the fresh task counts, keep the draft.
      if (incoming.token === s.base.token) return { base: incoming, draft: s.draft };
      return s;
    });
  }, [incoming]);

  const conflict = incoming && state && dirty && incoming.token !== state.base.token ? incoming : null;
  const checks = useMemo(() => (state ? checkDraft(state.draft, state.base.templatePrompts, state.base.templateHooks) : null), [state]);
  const errors = checks?.problems.filter((p) => p.severity === "error") ?? [];

  // What runs once the pending save has written the file (the leave dialog's Save leaves then); cleared if it doesn't.
  const afterSave = useRef<(() => void) | null>(null);
  const mutation = useMutation({
    mutationFn: ({ action, sent, ...input }: { action: "save" | "reset"; sent: TrackDraft; moves: Moves; stopRunning: boolean }) =>
      action === "save" ? save({ draft: withoutRowIds(sent), token: state!.base.token, create: !!fresh, copyOf: fresh?.copyOf, ...input }) : reset({ trackId, token: state!.base.token, ...input }),
    onSuccess: (result, { action, sent }) => {
      if ("stranded" in result) {
        setPending((p) => ({ action, stranded: result.stranded, ...(p?.turnsOnMerging ? { turnsOnMerging: true } : {}) }));
        return;
      }
      setPending(null);
      const after = "definition" in result ? afterSave.current : null;
      afterSave.current = null;
      if (fresh && "definition" in result) {
        // The new track is saved: from now on it's a track like any other, so the editor opens it.
        client.setQueryData(queryKeys.trackDefinition(result.definition.draft.id), { dir: fresh.dir, definition: result.definition });
        refresh();
        onCreated(result.definition.draft.id);
        after?.();
        return;
      }
      const definition = "definition" in result ? result.definition : result.conflict;
      client.setQueryData(queryKeys.trackDefinition(trackId), (old: { dir: string } | undefined) => ({ dir: old?.dir ?? "", definition }));
      if ("definition" in result) {
        // Edits made while the request was in flight stay in the draft, unsaved. A draft the file now
        // matches keeps its row ids too, so the open hook or Done row stays the one it was, but forgets
        // what its kind changes dropped: that is kept only until Save.
        setState((s) => {
          if (s && sameDraft(s.draft, definition.draft)) return { base: definition, draft: { ...s.draft, steps: s.draft.steps.map(({ dropped: _, ...c }) => c) } };
          return s && !sameDraft(s.draft, sent) ? { base: definition, draft: s.draft } : { base: definition, draft: withRowIds(definition.draft) };
        });
        // The board shows the change at once.
        refresh();
        after?.();
      }
    },
    onError: () => {
      afterSave.current = null;
    },
  });

  return {
    query,
    dir: fresh?.dir ?? query.data?.dir ?? "",
    isNew: !!fresh,
    copyOf: fresh?.copyOf,
    base: state?.base ?? null,
    draft: state?.draft ?? null,
    dirty,
    problems: checks?.problems ?? [],
    errors,
    conflict,
    pending,
    setDraft: (update: (draft: TrackDraft) => TrackDraft) => setState((s) => (s ? { ...s, draft: update(s.draft) } : s)),
    /** Renames the track. A new track's id follows its name, and so does its key until you change it. */
    rename: (name: string) =>
      setState((s) => {
        if (!s) return s;
        const draft = setTrackField(s.draft, "name", name);
        if (!fresh) return { ...s, draft };
        // Only a track made from a template can take the template's id; the server gave it that id
        // to begin with. A copy keeps its source's template but must never pass for a customized built-in.
        const fromTemplate = fresh.definition.draft.template !== undefined && fresh.definition.draft.id === fresh.definition.draft.template;
        // A track file that failed to load still holds its id, and Save would refuse it.
        const broken = tracks.errors.flatMap((e) => ("id" in e && typeof e.id === "string" ? [e.id] : []));
        const id = newTrackId(name, { taken: [...tracks.list().map((t) => t.id), ...broken], templateIds: tracks.templates.map((t) => t.id), ...(fromTemplate ? { template: s.draft.template } : {}) });
        const key = s.draft.key === keyFromName(s.draft.name) ? keyFromName(name) : s.draft.key;
        return { ...s, draft: { ...draft, id, ...(key !== undefined ? { key } : {}) } };
      }),
    discard: () => setState((s) => (s ? { base: incoming ?? s.base, draft: withRowIds((incoming ?? s.base).draft) } : s)),
    /** "Keep mine": the next save goes over the file as it is now. */
    keepMine: () => setState((s) => (s && incoming ? { base: incoming, draft: s.draft } : s)),
    /** Saves, or first asks for targets when the save would strand tasks. `after` runs once the file is written. */
    save: (after?: () => void) => {
      if (!state || mutation.isPending) return;
      afterSave.current = after ?? null;
      const stranded = strandedSteps(state.draft, state.base.taskCounts);
      // A new track's base is its template or source, which isn't a saved track that merged before.
      const turnsOnMerging = !!state.draft.merges && (!!fresh || !state.base.draft.merges);
      if (stranded.length > 0 || turnsOnMerging) setPending({ action: "save", stranded, ...(turnsOnMerging ? { turnsOnMerging } : {}) });
      else mutation.mutate({ action: "save", sent: state.draft, moves: [], stopRunning: true });
    },
    /** "Reset to built-in" for the whole track; the server says if it would strand tasks. */
    reset: () => {
      if (!state || mutation.isPending) return;
      mutation.mutate({ action: "reset", sent: state.draft, moves: [], stopRunning: true });
    },
    /** Finishes the pending save or reset with a target for each stranded step. */
    confirmTargets: (moves: Moves, stopRunning: boolean) => {
      if (!pending || !state || mutation.isPending) return;
      mutation.mutate({ action: pending.action, sent: state.draft, moves, stopRunning });
    },
    cancelTargets: () => {
      afterSave.current = null;
      setPending(null);
    },
    saving: mutation.isPending,
    saveError: mutation.error,
  };
}
