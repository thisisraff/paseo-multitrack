import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BoardSurface } from "./client/BoardSurface.tsx";
import { openTrackerSettings, setHost, showTracksCommand, taskScreenTitle } from "./client/host.ts";
import { TasksSidebarItem } from "./client/NeedsYouSidebar.tsx";
import { SettingsScreen } from "./client/SettingsScreen.tsx";
import { TaskPanel } from "./client/TaskPanel.tsx";
import { TaskScreen } from "./client/TaskScreen.tsx";
import { addTaskBadges } from "./client/TaskBadge.tsx";
import { startTaskPills } from "./client/task-pill.ts";
import { MULTITRACK_ICON } from "./client/icon.ts";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    setHost(client),
    client.addScreen({ id: "board", title: "Multitrack", Component: BoardSurface }),
    // A task on a compact layout (decision 70), or its doc screen anywhere (decision 24).
    client.addScreen({ id: "task", title: taskScreenTitle, Component: TaskScreen }),
    // With a count of what needs you and its list (decision 3).
    client.addSidebarHeaderItem({ id: "tasks", title: "Multitrack", Component: TasksSidebarItem }),
    // Sidebar only: opened from the board, the panel sits beside the chat, and the main tab bar's "+" doesn't offer it (decision 22).
    // Workspace context: one tab per workspace that Paseo keeps in its saved layout, and the only kind its panel list offers.
    client.addWorkspacePanel({ id: "task", title: "Task", icon: MULTITRACK_ICON, context: "workspace", locations: ["explorer"], Component: TaskPanel }),
    client.addSettingsScreen({ id: "sessions", title: "Multitrack", icon: MULTITRACK_ICON, Component: SettingsScreen }),
    client.addCommandCenterItem({
      id: "open-board",
      title: "Open task board",
      icon: MULTITRACK_ICON,
      keywords: ["multitrack", "kanban", "tasks", "inbox", "tracker"],
      context: "global",
      onSelect: ({ openSurface }) => openSurface("board"),
    }),
    client.addCommandCenterItem({
      id: "show-task",
      title: "Show task",
      icon: MULTITRACK_ICON,
      keywords: ["multitrack", "task", "card", "tracker"],
      context: "agent",
      onSelect: ({ openPanel }) => openPanel("task", { location: "explorer" }),
    }),
    client.addCommandCenterItem({
      id: "settings",
      title: "Multitrack settings",
      icon: "Settings",
      keywords: ["tracker", "settings", "qa", "session defaults"],
      context: "global",
      onSelect: openTrackerSettings,
    }),
    // A chip back to its task in the composer of every task's session (decision 22).
    startTaskPills(client),
    // Its key and ball on the task's workspace row in Paseo's sidebar, from the chips' round (decision 22).
    addTaskBadges(client),
    // Added once the host is set; the board takes it away on compact layouts.
    (showTracksCommand(true), () => showTracksCommand(false)),
  ];
  return () => cleanups.forEach((cleanup) => cleanup());
}
