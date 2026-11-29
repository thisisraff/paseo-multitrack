import type { PluginPopoverProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/react-native";
import { useCallback } from "react";
import { Pressable, Text, View } from "react-native";
import { needsYouNow } from "../shared/ball.ts";
import type { CardView } from "../shared/rpc.ts";
import { needsYou, useNeedsYouCount, useNeedsYouList } from "./hooks.ts";
import { openBoardFromSidebar, openTaskScreenFromSidebar } from "./host.ts";
import { InboxRow } from "./InboxRow.tsx";
import { Compact, ErrorText, SPACE, TYPE, WEIGHT } from "./ui.tsx";
import { MULTITRACK_ICON } from "./icon.ts";

/**
 * "Tasks" in Paseo's sidebar (decision 3): the Tasks page, and a count of what needs you with a
 * chevron, one button that opens the Needs you list beside the sidebar.
 */
export function TasksSidebarItem({ theme, layout, currentScreen, openScreen, openPopover }: PluginSidebarItemProps) {
  const { colors } = theme;
  const count = useNeedsYouCount().data?.count ?? 0;
  const trailing =
    count > 0 ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${count} ${count === 1 ? "task needs" : "tasks need"} you, show ${count === 1 ? "it" : "them"}`}
        onPress={() => openPopover(NeedsYouList)}
        hitSlop={layout.compact ? { top: 10, bottom: 10, left: 8, right: 8 } : undefined}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.xs, padding: SPACE.xs, opacity: pressed ? 0.6 : 1 })}
      >
        <View style={{ borderWidth: 1, borderColor: colors.statusWarning, borderRadius: 999, paddingHorizontal: SPACE.sm, minWidth: 20, alignItems: "center" }}>
          <Text style={{ color: colors.foreground, fontSize: TYPE.small, fontWeight: WEIGHT.semibold }}>{count}</Text>
        </View>
        <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
      </Pressable>
    ) : null;
  return <SidebarRow icon={MULTITRACK_ICON} onPress={() => openBoardFromSidebar(openScreen)} active={currentScreen?.screenId === "board" || currentScreen?.screenId === "task"} trailing={trailing} />;
}

/**
 * The board's Needs you rows in a popover, fetched on their own (`needs-you.list`) (a sheet on a phone). Popovers get no navigation, so a row
 * opens its task on the board, or as its own screen on a compact layout, and only actions that need none (Approve) act in place.
 */
export function NeedsYouList({ theme, layout, close, openScreen }: PluginPopoverProps) {
  const { colors } = theme;
  const board = useNeedsYouList();
  const tasks = needsYou(board.data?.tasks ?? []).filter(needsYouNow);
  // With rows from several projects, each row names its own.
  const manyProjects = new Set(tasks.map((t) => t.projectPath)).size > 1;
  const open = useCallback(
    (task: CardView) => {
      close();
      if (layout.compact) openTaskScreenFromSidebar(openScreen, { id: task.id, key: task.key });
      else openBoardFromSidebar(openScreen, task.id);
    },
    [close, openScreen, layout.compact],
  );
  // The desktop popover pads its content and shares our background, so its padding is the edge
  // above and below. The phone sheet sets the list off as a box under its own title, which needs its own.
  const edge = layout.compact ? SPACE.md : 0;
  return (
    <Compact.Provider value={layout.compact}>
      {/* The host sizes the popover (420 px wide on desktop) and scrolls it. */}
      <View style={{ backgroundColor: colors.surface1 }}>
        <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.semibold, paddingHorizontal: SPACE.md, paddingTop: edge, paddingBottom: SPACE.sm }}>Needs you</Text>
        <ErrorText theme={theme} error={board.error} />
        {board.data && tasks.length === 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.row, paddingHorizontal: SPACE.md, paddingBottom: edge }}>You're all caught up.</Text>
        ) : (
          <ScrollView>
            {tasks.map((t, i) => (
              <View key={t.id} style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
                <InboxRow task={t} theme={theme} open={false} onOpen={open} onAnswer={open} stacked flushBottom={!layout.compact && i === tasks.length - 1} showProject={manyProjects} />
              </View>
            ))}
          </ScrollView>
        )}
      </View>
    </Compact.Provider>
  );
}
