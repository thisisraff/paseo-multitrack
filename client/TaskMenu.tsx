import type { PluginTheme } from "@getpaseo/plugin";
import { runsInProject } from "../shared/hook-rows.ts";
import { useState } from "react";
import { View } from "react-native";
import { boardSteps } from "../shared/board-steps.ts";
import type { CardView } from "../shared/rpc.ts";
import { useArchive, useRefreshAll } from "./hooks.ts";
import { useBacklogAction } from "./StartSession.tsx";
import { useDropMove } from "./TrackBoard.tsx";
import { useTracks } from "./tracks.ts";
import { Menu, MenuItem, type Rect } from "./popover.tsx";
import { ErrorText, OPEN_SESSION_ICON, SPACE } from "./ui.tsx";

/**
 * A task's menu on a desktop board (decision 68): a small popover under the ⋯ that opened it, not
 * the phone's bottom sheet. Open, Open session, on a Backlog task Start <step> or Advance to <step>
 * (useBacklogAction), Move to (the track's steps, one click, the same default options as a drag),
 * More move options… (the full Move sheet: another track, the move's options) and Archive. A `Menu`
 * (decision 78), so the table's clipped corners can't cut it off; `anchor` is the ⋯ in window coordinates.
 */
export function TaskMenu({
  task,
  theme,
  anchor,
  onOpen,
  onOpenSession,
  onMoreOptions,
  onClose,
}: {
  task: CardView;
  theme: PluginTheme;
  anchor: Rect;
  onOpen: (id: string) => void;
  /** Absent when the task has no session to open. */
  onOpenSession?: () => void;
  onMoreOptions: (id: string) => void;
  onClose: () => void;
}) {
  const { colors } = theme;
  const [page, setPage] = useState<"main" | "move">("main");
  // Moving starts the new step's agent unless you say not to, as in the Move sheet.
  const [startAgent, setStartAgent] = useState(true);
  const tracks = useTracks();
  const track = tracks.find(task.trackId);
  const move = useDropMove();
  const backlog = useBacklogAction(task);
  const onward = !!backlog.pending;
  const refresh = useRefreshAll();
  const archiving = useArchive(task, () => refresh());
  // Nothing may move the task while it runs something in its project's main checkout (decision 43).
  const deploying = runsInProject(task);
  const steps = track ? boardSteps(track, [task]) : [];

  const error = archiving.error ?? move.error ?? backlog.error;

  const item = (key: string, props: Omit<Parameters<typeof MenuItem>[0], "theme">) => <MenuItem key={key} theme={theme} {...props} />;
  const separator = (key: string) => <View key={key} style={{ height: 1, backgroundColor: colors.border, marginVertical: SPACE.xs, marginHorizontal: SPACE.sm }} />;

  return (
    // Under the ⋯, right edges aligned, unless it only fits above (menuPlacement).
    <Menu theme={theme} label={`${task.key} actions`} anchor={anchor} align="end" width={240} page={page} onClose={onClose}>
        {page === "main"
          ? [
              item("open", { icon: "PanelRight", label: "Open", onPress: () => (onOpen(task.id), onClose()) }),
              onOpenSession ? item("session", { icon: OPEN_SESSION_ICON, label: "Open session", onPress: () => (onOpenSession(), onClose()) }) : null,
              // Open until it lands, so a refused start can say why here; the error slot outlives the item.
              backlog.action
                ? item("backlog", { icon: backlog.action.kind === "start" ? "Play" : "ArrowRight", label: backlog.pending ?? backlog.action.label, disabled: onward, onPress: () => backlog.run(onClose) })
                : null,
              separator("s1"),
              item("move", { icon: "ArrowRightLeft", label: "Move to", submenu: true, disabled: deploying || !track || onward, onPress: () => setPage("move") }),
              item("more", { icon: "SlidersHorizontal", label: "More move options…", disabled: deploying || onward, onPress: () => onMoreOptions(task.id) }),
              separator("s2"),
              // Closed by this press's own callback, which doesn't run once the menu is gone, so an archive
              // that lands after you dismissed this menu can't close the next one.
              item("archive", { icon: "Archive", label: archiving.isPending ? "Archiving…" : "Archive", disabled: archiving.isPending, onPress: () => archiving.mutate(undefined, { onSuccess: onClose }) }),
            ]
          : [
              item("back", { icon: "ChevronLeft", label: "Move to", muted: true, onPress: () => setPage("main") }),
              item("start", { icon: startAgent ? "SquareCheck" : "Square", label: "Start the step's work", toggle: startAgent, onPress: () => setStartAgent(!startAgent) }),
              separator("s3"),
              ...steps.map((c) => {
                const current = c.id === task.stepId;
                return item(c.id, {
                  label: c.name,
                  checked: current,
                  disabled: current || move.isPending,
                  // Open until the move lands, so a refused move can say why here rather than just snap back.
                  onPress: () => move.mutate({ task, trackId: task.trackId, stepId: c.id, runAutomation: startAgent }, { onSuccess: onClose }),
                });
              }),
            ]}
        {error ? (
          <View style={{ paddingHorizontal: SPACE.md, paddingTop: SPACE.xs }}>
            <ErrorText theme={theme} error={error} />
          </View>
        ) : null}
    </Menu>
  );
}

