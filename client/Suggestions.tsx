import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useContext, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { plainText } from "../shared/plain-text.ts";
import type { SuggestionView } from "../shared/suggestions.ts";
import { SuggestionModal } from "./SuggestionModal.tsx";
import { useTracks } from "./tracks.ts";
import { Compact, CountPill, LinkButton, SPACE, TYPE, WEIGHT } from "./ui.tsx";

/**
 * A task's suggested follow-ups, under the agent's message (decision 67): the open ones, from every report so a
 * newer one doesn't bury them, each a card; filed and dismissed ones fold below. A filed one opens its task with
 * `onOpenTask`. A card shows only a preview: pressing it opens the suggestion in its reader, to read in full and
 * to file or dismiss.
 */
export function SuggestedFollowUps({ suggestions, theme, onOpenTask }: { suggestions: readonly SuggestionView[]; theme: PluginTheme; onOpenTask?: (id: string) => void }) {
  const [showClosed, setShowClosed] = useState(false);
  const [readingId, setReadingId] = useState<number | null>(null);
  const open = suggestions.filter((s) => s.state === "open");
  const closed = suggestions.filter((s) => s.state !== "open");
  if (suggestions.length === 0) return null;
  return (
    <View style={{ gap: SPACE.sm }}>
      {open.length > 0 ? (
        // The count apart from the title, in its pill, as the panel's other sections show theirs.
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>Suggested follow-ups</Text>
          <CountPill theme={theme} count={open.length} />
        </View>
      ) : null}
      {open.map((s) => (
        <OpenSuggestion key={s.id} suggestion={s} theme={theme} onRead={() => setReadingId(s.id)} />
      ))}
      {closed.length > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
          <Icon name={showClosed ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
          <LinkButton theme={theme} muted label={`${closed.length} filed or dismissed`} hint={`${closed.length} filed or dismissed`} onPress={() => setShowClosed(!showClosed)} />
        </View>
      ) : null}
      {showClosed ? closed.map((s) => <ClosedSuggestion key={s.id} suggestion={s} theme={theme} onOpenTask={onOpenTask} onRead={() => setReadingId(s.id)} />) : null}
      <SuggestionModal suggestions={suggestions} readingId={readingId} theme={theme} onRead={setReadingId} />
    </View>
  );
}

/**
 * Whether the pointer, a press or the keyboard's focus is on a row, which then fills, as the board's other
 * pressable rows do. `row` goes on what fills and `press` on what's pressed: the same element, or the pressable
 * inside the row.
 */
function useLit() {
  const [lit, setLit] = useState(false);
  const on = () => setLit(true);
  const off = () => setLit(false);
  return {
    lit,
    row: { onPointerEnter: on, onPointerLeave: off },
    // A touch has no pointer to enter with, and nor has the keyboard.
    press: { onPressIn: on, onPressOut: off, onFocus: on, onBlur: off },
  };
}

/**
 * An open suggestion: a card, since a card reads as something to open, which a line of text beside two buttons
 * didn't. It has no File or Dismiss of its own: they're in the reader, after the description they were being
 * pressed without. The corner's expand icon says the card opens larger, in place; not the ↗ of Show all, which
 * leaves for the full page.
 */
function OpenSuggestion({ suggestion, theme, onRead }: { suggestion: SuggestionView; theme: PluginTheme; onRead: () => void }) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const track = useTracks().find(suggestion.trackId ?? "");
  const { lit, row, press } = useLit();
  return (
    <Pressable
      {...row}
      {...press}
      accessibilityRole="button"
      accessibilityLabel={`Read “${suggestion.title}”`}
      onPress={onRead}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: SPACE.sm, padding: SPACE.md, borderRadius: 8, backgroundColor: lit ? colors.surface2 : colors.surface1 }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: SPACE.xs }}>
        <Text style={{ color: colors.foreground, fontSize: compact ? TYPE.body : TYPE.row, fontWeight: WEIGHT.medium }}>{suggestion.title}</Text>
        {/* The number first: it's what agents call the suggestion by. Plain text on one run of lines: the description's own headings and line breaks would waste the two lines. */}
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }} numberOfLines={2}>
          {[`#${suggestion.id}`, track?.name, plainText(suggestion.description).replace(/\s+/g, " ").trim()].filter(Boolean).join(" · ")}
        </Text>
      </View>
      <Icon name="Maximize2" size={14} color={lit ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
}

/** A filed one links to its task while it exists; a dismissed one only shows. */
function ClosedSuggestion({ suggestion, theme, onOpenTask, onRead }: { suggestion: SuggestionView; theme: PluginTheme; onOpenTask?: (id: string) => void; onRead: () => void }) {
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.meta };
  const filed = suggestion.state === "filed" ? `Filed ${suggestion.filedTaskKey ?? ""}` : null;
  const taskId = suggestion.filedTaskId;
  const { lit, row, press } = useLit();
  return (
    // Padded as the open cards are, so its fill ends where they end and its text starts where theirs does.
    <View {...row} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, flexWrap: "wrap", paddingHorizontal: SPACE.md, paddingVertical: SPACE.xs, borderRadius: 6, backgroundColor: lit ? theme.colors.surface2 : "transparent" }}>
      <Pressable {...press} style={{ flexShrink: 1 }} accessibilityRole="button" accessibilityLabel={`Read “${suggestion.title}”`} onPress={onRead}>
        <Text style={muted}>{`#${suggestion.id} ${suggestion.title}`}</Text>
      </Pressable>
      {filed && taskId && suggestion.filedOpenable && onOpenTask ? (
        <LinkButton theme={theme} label={filed} onPress={() => onOpenTask(taskId)} />
      ) : (
        <Text style={muted}>{filed ?? "Dismissed"}</Text>
      )}
    </View>
  );
}
