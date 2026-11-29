import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useState, type ReactNode } from "react";
import { Platform, Text, View, type DimensionValue } from "react-native";
import { isTaskNotFound } from "../shared/errors.ts";
import { BoardPage, useBoardPage } from "./board-state.ts";
import { TaskDocView } from "./doc/TaskDocView.tsx";
import { DockScope } from "./dock.tsx";
import { PanelWorkspace, useOpenTaskScreen, useRefreshAll, useTaskDetail, useTrackerStatus } from "./hooks.ts";
import { openBoard, readTaskScreen } from "./host.ts";
import { BOARD_MIN_WIDTH, PANE_MIN_WIDTH, usePaneShare } from "./pane-width.ts";
import { useCaps } from "./platform.ts";
import { TaskPanelPage } from "./TaskPanelPage.tsx";
import { sidebarSurface } from "./sidebar-surface.ts";
import { TrackerUnavailable } from "./TrackerUnavailable.tsx";
import { Compact, SPACE, TaskDetailScope, TYPE, WEIGHT } from "./ui.tsx";

/**
 * A task as its own screen, on compact layouts (decision 70): Paseo's top row holds the back arrow and the
 * key, and the page below it is the Task panel's, with the pinned row and the dock. It stays compact if the
 * window widens, so it never remounts and loses an open form. Paseo's X then goes back, so unlike the board
 * it keeps it. As a page in `boardView`'s stack, it stops whatever it covers from polling and storing scroll.
 * Opened with `doc`, it's the doc screen (decision 24): the full doc, with the task pane beside it on wide layouts.
 */
export function TaskScreen(props: PluginScreenProps) {
  const page = useBoardPage();
  const status = useTrackerStatus();
  const unavailable = status.data && status.data.kind !== "ok" ? status.data : null;
  const { doc, from } = readTaskScreen(props.params);
  // The doc screen has no dock: compact, it shows the doc alone, and wide, the pane keeps its buttons in place.
  const scoped = (children: ReactNode) => (doc ? children : <DockScope>{children}</DockScope>);
  return (
    <Compact.Provider value={doc ? props.layout.compact : true}>
      {unavailable ? (
        <TrackerUnavailable theme={props.theme} status={unavailable} />
      ) : (
        <BoardPage.Provider value={page}>
          {scoped(
            <TaskDetailScope.Provider value={true}>
              <Screen {...props} doc={doc} from={from} />
            </TaskDetailScope.Provider>,
          )}
        </BoardPage.Provider>
      )}
    </Compact.Provider>
  );
}

type Read = ReturnType<typeof readTaskScreen>;

/** The most the doc screen's pane takes: the row less the doc's room. A CSS calc, so only on the web. */
const DOC_ROOM = Platform.OS === "web" ? (`calc(100% - ${BOARD_MIN_WIDTH}px)` as unknown as DimensionValue) : undefined;

function Screen(props: PluginScreenProps & Read) {
  const { taskId, key } = props.params;
  if (!taskId) return <Deleted theme={props.theme} taskKey={key} />;
  return props.doc ? <DocScreen {...props} taskId={taskId} doc={props.doc} /> : <TaskOnScreen {...props} taskId={taskId} />;
}

function TaskOnScreen({ taskId, theme, layout, host, navigation, params }: PluginScreenProps & { taskId: string }) {
  const caps = { ...useCaps(layout, host), compact: true };
  const refresh = useRefreshAll();
  const openLinked = useOpenTaskScreen();
  const detail = useTaskDetail(taskId);
  // This screen stays on the stack after Delete task, and a task deleted elsewhere ends up here.
  // `failureReason` as well: it's there from the first failure, while the query still retries with the old page.
  if (isTaskNotFound(detail.error ?? detail.failureReason)) return <Deleted theme={theme} taskKey={detail.data?.task.key ?? params.key} />;
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <TaskPanelPage
        taskId={taskId}
        theme={theme}
        navigation={navigation}
        caps={caps}
        back={null}
        onOpenTask={openLinked}
        onExpand={(doc) => openLinked(taskId, { key: params.key, doc })}
        onDeleted={() => {
          void refresh();
          openBoard();
        }}
        startError={params.startError}
      />
    </View>
  );
}

/**
 * The doc screen: the full doc, and on wide layouts the task pane beside it at the board pane's width. Paseo's
 * top row is its only way back, so neither has a back link of its own. The doc is always the first child, so
 * widening or narrowing the window never remounts it and loses a draft.
 */
function DocScreen({ taskId, theme, layout, host, navigation, params, doc, from }: PluginScreenProps & { taskId: string; doc: NonNullable<Read["doc"]>; from: Read["from"] }) {
  const caps = useCaps(layout, host);
  const refresh = useRefreshAll();
  const openLinked = useOpenTaskScreen();
  const detail = useTaskDetail(taskId);
  // The pane's own See more and Expand switch this doc rather than push another screen. `seq` re-applies
  // the tab even when it's the same, and the doc keeps a draft that's being edited.
  const [request, setRequest] = useState({ ...doc, seq: 0 });
  const share = usePaneShare();
  if (isTaskNotFound(detail.error ?? detail.failureReason)) return <Deleted theme={theme} taskKey={detail.data?.task.key ?? params.key} />;
  // A linked task opens its own doc screen beside a pane; a compact one has no pane, so it opens the task screen.
  const openTask = (id: string) => openLinked(id, layout.compact ? {} : { doc: { tab: "definition" } });
  return (
    <PanelWorkspace.Provider value={from?.workspaceId ?? null}>
      <View style={{ flex: 1, flexDirection: "row", backgroundColor: theme.colors.surface0 }}>
        <View style={{ flex: 1 }}>
          <TaskDocView key={taskId} taskId={taskId} theme={theme} caps={caps} tab={request.tab} edit={request.edit} seq={request.seq} onOpenTask={openTask} />
        </View>
        {layout.compact ? null : (
          // A share of the row rather than a measured width, so the first frame already has it and the pane doesn't jump.
          // Like the board's pane (`paneWidth`), it leaves the doc 400 px where it can (web's calc; CSS lets the pane's
          // minimum win over it), and the doc has no minimum of its own, so a narrow row never pushes the pane off its edge.
          <View style={{ width: `${share * 100}%`, minWidth: PANE_MIN_WIDTH, maxWidth: DOC_ROOM, flexShrink: 1, borderLeftWidth: 1, borderLeftColor: theme.colors.border, backgroundColor: sidebarSurface(theme, caps.web) }}>
            <TaskPanelPage
              taskId={taskId}
              theme={theme}
              navigation={navigation}
              caps={caps}
              here={from?.agentId}
              back={null}
              onOpenTask={openTask}
              onExpand={({ tab, edit = false }) => setRequest((r) => ({ tab, edit, seq: r.seq + 1 }))}
              onDeleted={() => {
                void refresh();
                openBoard();
              }}
            />
          </View>
        )}
      </View>
    </PanelWorkspace.Provider>
  );
}

function Deleted({ theme, taskKey }: { theme: PluginTheme; taskKey: string | undefined }) {
  return (
    <View style={{ flex: 1, padding: SPACE.lg, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: TYPE.body, fontWeight: WEIGHT.semibold }}>{`${taskKey ?? "This task"} was deleted`}</Text>
    </View>
  );
}
