import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMutation } from "@tanstack/react-query";
import { useContext, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import { suggestionDismissRpc, suggestionFileRpc, suggestionReopenRpc } from "../shared/rpc.ts";
import type { SuggestionView } from "../shared/suggestions.ts";
import { defaultTrack, firstStep, type Track } from "../shared/tracks.ts";
import { useAcknowledge } from "./acknowledge.ts";
import { useRefreshAll } from "./hooks.ts";
import { Markdown } from "./markdown/Markdown.tsx";
import { useTracks } from "./tracks.ts";
import { Button, Compact, ErrorText, IconButton, type PressState, SPACE, TOUCH_TARGET, TYPE, WEIGHT } from "./ui.tsx";
import { Dialog, Menu } from "./popover.tsx";

/** The track a suggestion files on: its own, or the default one when it names none or its track is gone, as the store does. */
export function useSuggestionTrack(suggestion: SuggestionView): Track | undefined {
  const tracks = useTracks();
  return tracks.find(suggestion.trackId ?? "") ?? defaultTrack(tracks);
}

/** What a File and start that filed the task but didn't start it says. It doesn't say where the task is: a start that failed has usually moved it into its first step already. */
function startFailure(taskKey: string, stepName: string | undefined, startError: string): string {
  return `Filed ${taskKey}, but ${stepName ?? "its first step"} didn't start: ${startError}`;
}

/** Filing, dismissing and reopening one suggestion (decision 67), each acknowledged. */
export function useSuggestionActions(suggestion: SuggestionView, stepName?: string) {
  const file = useRpc(suggestionFileRpc);
  const dismiss = useRpc(suggestionDismissRpc);
  const reopen = useRpc(suggestionReopenRpc);
  const refresh = useRefreshAll();
  const acknowledge = useAcknowledge();
  // Whether the view that filed is still up to say why a start failed: the reader can be closed or paged away while the request runs.
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const filing = useMutation({
    mutationFn: ({ start }: { start: boolean }) => file(start ? { id: suggestion.id, start } : { id: suggestion.id }),
    onSuccess: ({ task, startError, startNote }, { start }) => {
      // A start that failed isn't acknowledged as one: the reader says why instead, or a toast once the reader is gone.
      if (startError) {
        if (!shown.current) acknowledge(startFailure(task.key, stepName, startError));
      } else
        acknowledge(!start ? `Filed ${task.key} in Backlog` : startNote ? `Filed ${task.key} · ${startNote}` : `Filed ${task.key} and started ${stepName ?? "it"}`);
      refresh();
    },
  });
  const dismissing = useMutation({
    mutationFn: () => dismiss({ id: suggestion.id }),
    onSuccess: () => {
      acknowledge(`Dismissed “${suggestion.title}”`);
      refresh();
    },
  });
  const reopening = useMutation({
    mutationFn: () => reopen({ id: suggestion.id }),
    onSuccess: () => {
      acknowledge(`Reopened “${suggestion.title}”`);
      refresh();
    },
  });
  return { filing, dismissing, reopening, busy: filing.isPending || dismissing.isPending || reopening.isPending, error: filing.error ?? dismissing.error ?? reopening.error };
}

/**
 * One suggested follow-up to read in full (decision 67): its title pinned over its description, and the ways to
 * close it. A `Dialog` (decision 78), so it covers the whole window from any of the views that list suggestions, the narrow Task
 * panel beside a session included, and Escape and the back buttons close it. Always the same
 * size, so stepping through a task's suggestions doesn't move the buttons: 85% of the window's height, and at
 * most 720, so that on a tall window a short suggestion doesn't sit in a tall, empty column. `readingId` is the suggestion shown;
 * `onRead` moves to another one or, with null, closes.
 */
export function SuggestionModal({ suggestions, readingId, theme, onRead }: { suggestions: readonly SuggestionView[]; readingId: number | null; theme: PluginTheme; onRead: (id: number | null) => void }) {
  const compact = useContext(Compact);
  const suggestion = suggestions.find((s) => s.id === readingId);
  if (!suggestion) return null;
  const { colors } = theme;
  const close = () => onRead(null);
  return (
    <Dialog label={suggestion.title} onClose={close}>
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: compact ? 0 : SPACE.xxl }}>
        {/* Before the backdrop, so focus moves into the reader, not onto the backdrop; above it by zIndex. */}
        <View
          style={[
            { width: "100%", zIndex: 1, backgroundColor: colors.surface1 },
            compact ? { height: "100%" } : { maxWidth: 640, height: "85%", maxHeight: 720, borderRadius: 12, borderWidth: 1, borderColor: colors.border, shadowColor: "#000", shadowOpacity: 0.35, shadowRadius: 24, shadowOffset: { width: 0, height: 8 } },
          ]}
        >
          {/* Keyed: another suggestion starts at the top, with no error of the last one. */}
          <Reader key={suggestion.id} suggestion={suggestion} suggestions={suggestions} theme={theme} onRead={onRead} />
        </View>
        <Pressable style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0,0,0,0.5)" }} onPress={close} accessibilityLabel="Close" focusable={false} />
      </View>
    </Dialog>
  );
}

function Reader({
  suggestion,
  suggestions,
  theme,
  onRead,
}: {
  suggestion: SuggestionView;
  suggestions: readonly SuggestionView[];
  theme: PluginTheme;
  onRead: (id: number | null) => void;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const track = useSuggestionTrack(suggestion);
  const step = track && firstStep(track);
  const { filing, dismissing, reopening, busy, error } = useSuggestionActions(suggestion, step?.name);
  const gutter = compact ? SPACE.lg : SPACE.xxxl;
  // The pager steps through the open ones; a filed or dismissed one is read on its own.
  const open = suggestions.filter((s) => s.state === "open");
  const at = open.findIndex((s) => s.id === suggestion.id);
  const go = (by: number) => onRead(open[(at + by + open.length) % open.length]!.id);
  // Where to go once this one is filed or dismissed: the next open one, the one before the last, else out.
  const after = at < 0 ? null : (open[at + 1] ?? open[at - 1] ?? null)?.id ?? null;
  const file = (start: boolean) => {
    // A task that was filed but didn't start stays up, to say why.
    filing.mutate({ start }, { onSuccess: ({ startError }) => (startError ? undefined : onRead(after)) });
  };
  const started = filing.data?.startError ? startFailure(filing.data.task.key, step?.name, filing.data.startError) : null;
  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs, paddingHorizontal: compact ? SPACE.sm : SPACE.lg, paddingTop: SPACE.sm }}>
        {at >= 0 && open.length > 1 ? <IconButton theme={theme} icon="ChevronLeft" bare hint="Previous suggestion" onPress={() => go(-1)} /> : <View style={{ width: SPACE.md }} />}
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{`Suggested follow-up #${suggestion.id}${at >= 0 && open.length > 1 ? ` · ${at + 1} of ${open.length}` : ""}`}</Text>
        {at >= 0 && open.length > 1 ? <IconButton theme={theme} icon="ChevronRight" bare hint="Next suggestion" onPress={() => go(1)} /> : null}
        <View style={{ flex: 1 }} />
        <IconButton theme={theme} icon="X" bare hint="Close" onPress={() => onRead(null)} />
      </View>
      {/* Pinned: only the description scrolls under the title. */}
      <View style={{ gap: SPACE.xs, paddingHorizontal: gutter, paddingTop: SPACE.sm, paddingBottom: SPACE.lg, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: TYPE.page, lineHeight: 26, fontWeight: WEIGHT.semibold, letterSpacing: -0.3 }}>{suggestion.title}</Text>
        {track ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.row }}>{`Files as a ${track.name} task`}</Text> : null}
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: gutter, paddingVertical: SPACE.xl }}>
        <Markdown source={suggestion.description} theme={theme} />
      </ScrollView>
      <View style={{ paddingHorizontal: gutter, paddingVertical: SPACE.lg, borderTopWidth: 1, borderTopColor: colors.border, gap: SPACE.sm }}>
        <ErrorText theme={theme} error={started ?? error} />
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: SPACE.sm }}>
          {suggestion.state === "open" ? (
            <>
              <Button theme={theme} label="Dismiss" pending={dismissing.isPending ? "Dismissing…" : undefined} disabled={busy} onPress={() => dismissing.mutate(undefined, { onSuccess: () => onRead(after) })} />
              <FileButton theme={theme} stepName={step?.name} pending={filing.isPending ? (filing.variables.start ? `Starting ${step?.name ?? ""}…` : "Filing…") : undefined} disabled={busy} onFile={file} />
            </>
          ) : (
            <>
              <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: TYPE.row }}>{suggestion.state === "filed" ? `Filed ${suggestion.filedTaskKey ?? ""}` : "Dismissed"}</Text>
              {/* A dismissal is one click, so it can be undone here; a filed one's undo is deleting its task. */}
              {suggestion.state === "dismissed" ? <Button theme={theme} label="Reopen" pending={reopening.isPending ? "Reopening…" : undefined} disabled={busy} onPress={() => reopening.mutate()} /> : null}
            </>
          )}
        </View>
      </View>
    </>
  );
}

/**
 * The reader's one filled control. Its face files in Backlog; its caret opens a menu with the other way to file,
 * File and start. The face never changes to the last choice, so a click on it never starts an agent, and since the
 * menu isn't a selector it doesn't repeat the face's action.
 */
function FileButton({
  theme,
  stepName,
  pending,
  disabled,
  onFile,
}: {
  theme: PluginTheme;
  /** The first step of the suggestion's track; without one (it has no agent) there's nothing to start, and no caret. */
  stepName?: string;
  pending?: string;
  disabled: boolean;
  onFile: (start: boolean) => void;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const height = compact ? TOUCH_TARGET : undefined;
  const [menu, setMenu] = useState(false);
  const caret = useRef<View>(null);
  return (
    <View>
      {menu && stepName ? (
        // Over the reader, above the caret, right edges aligned (decision 78).
        <Menu theme={theme} label="More ways to file" anchor={caret} align="end" width={300} above onClose={() => setMenu(false)}>
          <Pressable
            role="menuitem"
            accessibilityLabel={`File and start ${stepName}`}
            onPress={() => (setMenu(false), onFile(true))}
            style={(state) => ({ marginHorizontal: SPACE.xs, paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm, borderRadius: 6, gap: SPACE.xs, backgroundColor: (state as PressState).hovered || state.pressed ? colors.surface2 : "transparent" })}
          >
            <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium }}>{`File and start ${stepName}`}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{`The ${stepName} agent starts on it right away.`}</Text>
          </Pressable>
        </Menu>
      ) : null}
      <View style={{ flexDirection: "row", backgroundColor: colors.accent, borderRadius: 6, overflow: "hidden", opacity: disabled && !pending ? 0.5 : 1 }}>
        <Pressable
          accessibilityRole="button"
          disabled={disabled}
          onPress={() => onFile(false)}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.sm, paddingHorizontal: SPACE.lg, paddingVertical: SPACE.sm, minHeight: height, opacity: pressed ? 0.8 : 1 })}
        >
          {pending ? <ActivityIndicator size="small" color={colors.accentForeground} /> : null}
          <Text style={{ color: colors.accentForeground, fontSize: TYPE.row, fontWeight: WEIGHT.medium }}>{pending ?? "File in Backlog"}</Text>
        </Pressable>
        {stepName ? (
          <>
            <View style={{ width: 1, backgroundColor: colors.accentForeground, opacity: 0.3 }} />
            <Pressable
              ref={caret}
              accessibilityRole="button"
              accessibilityLabel="More ways to file"
              aria-haspopup="menu"
              aria-expanded={menu}
              aria-disabled={disabled}
              disabled={disabled}
              onPress={() => setMenu(!menu)}
              style={({ pressed }) => ({ paddingHorizontal: SPACE.sm, minWidth: height, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.8 : 1, backgroundColor: menu ? "rgba(0,0,0,0.15)" : "transparent" })}
            >
              <Icon name={menu ? "ChevronUp" : "ChevronDown"} size={14} color={colors.accentForeground} />
            </Pressable>
          </>
        ) : null}
      </View>
    </View>
  );
}
