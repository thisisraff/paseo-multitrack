import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, View } from "react-native";
import { DockScope } from "./dock.tsx";
import { PanelWorkspace, useLeaveWhenArchived, useOpenTaskScreen, useRefreshAll, useTaskIdForWorkspace } from "./hooks.ts";
import { canOpenBoard, openBoard, type DocTab } from "./host.ts";
import { useCaps } from "./platform.ts";
import { PanelSkeleton, TaskPanelPage, type Back } from "./TaskPanelPage.tsx";
import { Compact, SPACE, TaskDetailScope } from "./ui.tsx";

/**
 * In a task's workspace, beside its sessions: the task and where it stands. A workspace panel isn't told which
 * session is on screen, so nothing here is tagged "This session".
 */
export function TaskPanel(props: PluginWorkspacePanelProps) {
  // Beside a session on a phone, the panel's controls get touch-sized too, and the decision docks.
  const panel = (
    <Compact.Provider value={props.layout.compact}>
      <TaskDetailScope.Provider value={true}>
        <Panel {...props} />
      </TaskDetailScope.Provider>
    </Compact.Provider>
  );
  return props.layout.compact ? <DockScope>{panel}</DockScope> : panel;
}

function Panel({ theme, layout, host, navigation, workspaceId }: PluginWorkspacePanelProps) {
  const caps = useCaps(layout, host);
  const lookup = useTaskIdForWorkspace(workspaceId);
  const refresh = useRefreshAll();
  const openScreen = useOpenTaskScreen();
  // The host can't point a panel elsewhere, so linked tasks (spun off, or the origin) open here.
  const [viewingTaskId, setViewingTaskId] = useState<string | null>(null);
  const taskId = lookup.data?.taskId;
  useLeaveWhenArchived(workspaceId, taskId);
  if (!taskId) {
    if (lookup.isPending) return <PanelSkeleton theme={theme} />;
    return (
      <View style={{ flex: 1, padding: SPACE.lg }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>This workspace isn't part of a tracked task.</Text>
      </View>
    );
  }
  const shown = viewingTaskId && viewingTaskId !== taskId ? viewingTaskId : taskId;
  // The doc screen opens over the session, and back returns to it with this panel as it was. Only this workspace's
  // own task carries it along, so the pane there still knows its workspace.
  const expand = (doc: { tab: DocTab; edit?: boolean }) => openScreen(shown, { doc, from: shown === taskId ? { workspaceId } : undefined });
  const back: Back =
    shown !== taskId
      ? { ownTaskId: taskId, hint: "Back to this workspace's task", onPress: () => setViewingTaskId(null) }
      : canOpenBoard()
        ? { label: "Tasks", hint: "Back to the task board", onPress: openBoard }
        : null;
  return (
    <PanelWorkspace.Provider value={workspaceId}>
      <TaskPanelPage
        key={shown}
        taskId={shown}
        theme={theme}
        navigation={navigation}
        caps={caps}
        back={back}
        onOpenTask={setViewingTaskId}
        onExpand={expand}
        onDeleted={() => {
          setViewingTaskId(null);
          refresh();
        }}
      />
    </PanelWorkspace.Provider>
  );
}
