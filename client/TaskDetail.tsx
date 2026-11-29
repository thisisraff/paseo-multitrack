import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { DocTab } from "./host.ts";
import { useRefreshAll } from "./hooks.ts";
import type { Caps } from "./platform.ts";
import { TaskPanelPage } from "./TaskPanelPage.tsx";
import { TaskDetailScope } from "./ui.tsx";

type Host = Pick<PluginSurfaceProps, "theme" | "navigation">;

/**
 * The board's detail pane: the Task panel's page (decision 62), with Close beside More. One page in both
 * places, so the board and a session's sidebar show a task the same way.
 */
export function TaskDetail({
  taskId,
  theme,
  navigation,
  onClose,
  caps,
  onOpenTask,
  onExpand,
  focus,
  startError,
}: Host & {
  taskId: string;
  onClose?: () => void;
  caps: Caps;
  /** Opens a linked task (origin, or one spun off). */
  onOpenTask?: (id: string) => void;
  /** Opens the task's full-size doc on a tab (`edit`: straight into editing the definition). */
  onExpand?: (opts: { tab: DocTab; edit?: boolean }) => void;
  /** Opened by Answer: focus the reply form on the web. */
  focus?: "reply";
  /** Create and start created the task but its first step didn't start: why. */
  startError?: string;
}) {
  const refresh = useRefreshAll();
  return (
    <TaskDetailScope.Provider value={true}>
      <TaskPanelPage
        taskId={taskId}
        theme={theme}
        navigation={navigation}
        caps={caps}
        back={null}
        onOpenTask={onOpenTask ?? (() => {})}
        onExpand={onExpand ?? (() => {})}
        onDeleted={() => {
          refresh();
          onClose?.();
        }}
        onClose={onClose ?? (() => {})}
        focus={focus}
        startError={startError}
      />
    </TaskDetailScope.Provider>
  );
}
