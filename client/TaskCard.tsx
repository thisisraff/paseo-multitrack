import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { memo, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { prKeptFresh } from "../shared/pull-request.ts";
import type { CardView } from "../shared/rpc.ts";
import { timeAgo } from "../shared/time.ts";
import { WrapupActions } from "./Delivered.tsx";
import { PrChip } from "./PrChip.tsx";
import { ARCHIVED_OPACITY, FADE, ballColor, ballTone } from "./style.ts";
import { type PressState, SPACE, StatusMark, TYPE, WEIGHT } from "./ui.tsx";
import { onRightClick } from "./web.ts";

const TITLE_LINES = 3;
/** The ⋯ in the card's corner. */
const MENU_SIZE = 22;

/**
 * A task in its track's step: the title, where the ball is, and the key. No message preview:
 * Needs you already shows it. Backlog and Done cards are only the title and the key. Memoized: a
 * board repeats it per task, and a poll should re-render only the cards whose task changed.
 */
export const TaskCard = memo(function TaskCard({
  task,
  theme,
  showProject = true,
  open = false,
  flash = false,
  onPress,
  onMenu,
}: {
  task: CardView;
  theme: PluginTheme;
  /** Off when every task is in the same project. */
  showProject?: boolean;
  /** The task is open in the pane beside the board. */
  open?: boolean;
  /** An agent's outcome just moved the task here. */
  flash?: boolean;
  onPress: () => void;
  /** Opens the card's Move sheet, from its ⋯ or a right-click on web. */
  onMenu?: () => void;
}) {
  const { colors } = theme;
  const [hovered, setHovered] = useState(false);
  const color = ballColor(task.ball.state, theme);
  const since = timeAgo(task.ball.since);
  const done = task.ball.state === "done";
  const settled = task.ball.state === "backlog" || done;
  const failed = task.wrapup?.state === "failed";
  const project = showProject ? task.projectName : null;
  // The card's own button, its ⋯ and a failed Done action's buttons are siblings: react-native-web
  // renders each as a <button>, and a button inside a button is invalid HTML.
  return (
    <View
      {...onRightClick(onMenu)}
      style={{
        backgroundColor: colors.surface2,
        borderColor: open ? colors.accent : hovered ? colors.foregroundMuted : colors.border,
        borderWidth: 1,
        borderRadius: 8,
        // An archived card shows only with Show archived on, dimmed.
        opacity: task.archivedAt ? ARCHIVED_OPACITY : 1,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${task.title}, ${task.ball.reason}`}
        onPress={onPress}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={({ pressed }: PressState) => ({ paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm, gap: SPACE.xs, opacity: pressed ? 0.85 : 1 })}
      >
        <View style={{ flexDirection: "row", gap: SPACE.xs, alignItems: "flex-start", paddingRight: onMenu ? MENU_SIZE - 4 : 0 }}>
          {done ? <View style={{ height: 20, justifyContent: "center" }}><StatusMark theme={theme} tone="done" size={12} /></View> : null}
          <Text style={{ color: done ? colors.foregroundMuted : colors.foreground, fontSize: TYPE.body, lineHeight: 20, fontWeight: WEIGHT.medium, flexShrink: 1 }} numberOfLines={TITLE_LINES}>
            {task.title}
          </Text>
        </View>
        {settled ? null : (
          <View style={{ flexDirection: "row", gap: SPACE.xs, alignItems: "center" }}>
            <StatusMark theme={theme} tone={ballTone(task.ball.state)} size={12} />
            <Text style={{ color: task.ball.state === "idle" ? colors.foregroundMuted : color, fontSize: TYPE.meta, flexShrink: 1 }} numberOfLines={1}>
              {task.ball.reason}
            </Text>
            {/* Its own text, so a long reason truncates before the time does. */}
            {since ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, flexShrink: 0 }} numberOfLines={1}>{`· ${since}`}</Text> : null}
          </View>
        )}
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, flexShrink: 0 }} numberOfLines={1}>
            {task.key}
          </Text>
          {task.archivedAt ? <ArchivedLabel theme={theme} /> : null}
          {project ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, flexShrink: 1 }} numberOfLines={1}>
              {project}
            </Text>
          ) : null}
          {task.attachmentCount > 0 ? (
            <View accessibilityLabel={`${task.attachmentCount} attachments`} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs, flexShrink: 0 }}>
              <Icon name="Paperclip" size={11} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>{task.attachmentCount}</Text>
            </View>
          ) : null}
          {/* Open suggested follow-ups wait on you even on a Done card (decision 67). */}
          {task.suggestedCount > 0 ? (
            <Text style={{ color: colors.accent, fontSize: TYPE.small, flexShrink: 0 }} numberOfLines={1}>
              {`${task.suggestedCount} suggested`}
            </Text>
          ) : null}
          {task.pr ? (
            <View style={{ flexShrink: 1, minWidth: 0 }}>
              <PrChip pr={task.pr} theme={theme} />
            </View>
          ) : null}
          {/* Outside the chip's wrapper, which shrinks and truncates in narrow lanes. */}
          {task.prSize ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, flexShrink: 0 }} numberOfLines={1}>
              {`+${task.prSize.additions} −${task.prSize.deletions}`}
            </Text>
          ) : null}
          {task.prConflictsWith && prKeptFresh(task) ? (
            <Text accessibilityLabel={`Conflicts with ${task.prConflictsWith}`} style={{ color: colors.statusWarning, fontSize: TYPE.small, flexShrink: 0 }} numberOfLines={1}>
              Conflicts
            </Text>
          ) : null}
        </View>
      </Pressable>
      {/* A failed Done action isn't under Needs you (decision 57), so its buttons stay on the card; a step's failed hook keeps them there too. */}
      {failed ? (
        <View style={{ paddingHorizontal: SPACE.md, paddingBottom: SPACE.sm, gap: SPACE.sm }}>
          <ActionFailed message={`${task.wrapup!.name} failed: ${task.wrapup!.detail ?? "unknown error"}`} theme={theme} />
          {task.archivedAt ? null : <WrapupActions task={task} theme={theme} />}
        </View>
      ) : null}
      {onMenu ? (
        // Always shown, not on hover only (decision 62).
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Actions for ${task.title}`}
          onPress={onMenu}
          style={({ pressed, hovered }: PressState) => ({
            position: "absolute",
            top: 4,
            right: 4,
            width: MENU_SIZE,
            height: MENU_SIZE,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: hovered ? colors.surface1 : "transparent",
            opacity: pressed ? 0.5 : 1,
          })}
        >
          <Icon name="Ellipsis" size={16} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
      <View
        pointerEvents="none"
        testID={flash ? "card-flash" : undefined}
        style={[
          { position: "absolute", top: -1, left: -1, right: -1, bottom: -1, borderRadius: 8, borderWidth: 2, borderColor: colors.accent, opacity: flash ? 1 : 0 },
          Platform.OS === "web" ? FADE : null,
        ]}
      />
    </View>
  );
});

/** Marks an archived task where it shows on the board. */
export function ArchivedLabel({ theme }: { theme: PluginTheme }) {
  return (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.small, fontWeight: WEIGHT.semibold, flexShrink: 0 }} numberOfLines={1}>
      Archived
    </Text>
  );
}

/** A small ⚠ on a Done card whose action failed; the error shows on hover or press. */
function ActionFailed({ message, theme }: { message: string; theme: PluginTheme }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={{ alignItems: "flex-start" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={message}
        onPress={() => setOpen(!open)}
        onHoverIn={() => setOpen(true)}
        onHoverOut={() => setOpen(false)}
        hitSlop={6}
      >
        <Icon name="TriangleAlert" size={14} color={theme.colors.statusWarning} />
      </Pressable>
      {open ? <Text style={{ color: theme.colors.statusWarning, fontSize: TYPE.small }}>{message}</Text> : null}
    </View>
  );
}
