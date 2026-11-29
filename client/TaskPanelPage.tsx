import type { PluginTheme } from "@getpaseo/plugin";
import { runsInProject } from "../shared/hook-rows.ts";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useContext, useRef, useState, type ReactNode, type RefObject } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { errorMessage, isTaskNotFound } from "../shared/errors.ts";
import { DONE, findStep, firstStep, isScriptStep } from "../shared/tracks.ts";
import { plainText } from "../shared/plain-text.ts";
import type { TaskAgentView, TaskView } from "../shared/rpc.ts";
import type { HookRow } from "../shared/hook-rows.ts";
import { timeAgo } from "../shared/time.ts";
import { AttachmentList } from "./doc/AttachmentList.tsx";
import { latestReport, TaskDocView } from "./doc/TaskDocView.tsx";
import { DockOutlet } from "./dock.tsx";
import { HookList } from "./HookList.tsx";
import { openTaskSession, type DocTab, type Navigation } from "./host.ts";
import { useArchive, useRefreshAll, useTaskDetail } from "./hooks.ts";
import { Markdown, type DocFiles } from "./markdown/Markdown.tsx";
import { MoveTo } from "./MoveTo.tsx";
import type { Caps } from "./platform.ts";
import { sessionLabels, SessionSwitcher } from "./SessionSwitcher.tsx";
import { SessionComposer } from "./StartSession.tsx";
import { ballTone } from "./style.ts";
import { SuggestedFollowUps } from "./Suggestions.tsx";
import { ModelsSection } from "./TaskModels.tsx";
import { Breadcrumb, DeleteTask, NewFollowUp, PrLine, Timeline } from "./task-sections.tsx";
import { Menu, MenuItem } from "./popover.tsx";
import { useTracks } from "./tracks.ts";
import { useUpload } from "./upload.ts";
import { pickFiles } from "./web.ts";
import { useYourMove, YourMove } from "./YourMove.tsx";
import { Button, Compact, DisclosureRow, ErrorText, IconButton, LinkButton, QuietLink, RefreshError, SPACE, SubViewHeader, TYPE, WEIGHT, CountPill } from "./ui.tsx";

/**
 * The board's detail pane shows the same page (decision 62): Close beside More instead of the panel's back. `focus` lands on the reply form (Answer on a
 * Needs you row); `startError` says why Create and start didn't start the first step.
 */
type PaneOptions = { onClose?: () => void; focus?: "reply"; startError?: string };

type Detail = NonNullable<ReturnType<typeof useTaskDetail>["data"]>;
type SubView = "session" | "move" | "definition";

/** Where the panel's back goes: the board ("Tasks"), or this session's own task while a linked one is shown. */
export type Back = ({ label: string } | { ownTaskId: string }) & { hint: string; onPress: () => void } | null;

/**
 * The Task panel's page (decision 62), beside a session on desktop and on a phone, and on a task screen (decision 70): the pinned top bar
 * (back and More), then in the scroll the header with the flow strip and the PR, Your move as the
 * page's only container, the latest report, checks (in Done), suggested follow-ups, sessions and the folded
 * details. More's tools open as sub-views in place of the page. On a phone the decision's buttons dock below
 * the scroll.
 */
export function TaskPanelPage({
  taskId,
  theme,
  navigation,
  caps,
  here,
  back,
  onOpenTask,
  onExpand,
  onDeleted,
  onClose,
  focus,
  startError,
}: {
  taskId: string;
  theme: PluginTheme;
  navigation: Navigation | undefined;
  caps: Caps;
  /** The session the panel sits beside, when the task shown is its own. */
  here?: string;
  back: Back;
  onOpenTask: (id: string) => void;
  onExpand: (opts: { tab: DocTab; edit?: boolean }) => void;
  onDeleted: () => void;
} & PaneOptions) {
  const detail = useTaskDetail(taskId);
  const [view, setView] = useState<SubView | null>(null);
  const { colors } = theme;
  if (detail.isPending) return <PanelSkeleton theme={theme} onClose={onClose} />;
  const retry = () => void detail.refetch();
  // A failed poll keeps the last data: the page stays mounted so drafts and typed text survive it.
  if (detail.isError && (!detail.data || isTaskNotFound(detail.error))) return <PanelError theme={theme} taskKey={detail.data?.task.key ?? null} error={detail.error} retrying={detail.isFetching} onRetry={retry} onClose={onClose} />;
  const data = detail.data;
  // The definition sub-view is the task doc, which shows its own.
  const stale = detail.isError && view !== "definition" ? <View style={{ padding: SPACE.sm }}><RefreshError theme={theme} error={detail.error} retrying={detail.isFetching} onRetry={retry} /></View> : null;
  if (view) return <SubViewPage view={view} data={data} theme={theme} caps={caps} stale={stale} onBack={() => setView(null)} />;
  return (
    // No background of its own: the host's shows through, so in the explorer sidebar it matches Files, and in a
    // workspace tab the main area. The pane beside the board or the doc paints that sidebar colour behind it
    // (`sidebarSurface`), and the compact task screen surface0.
    <View style={{ flex: 1 }}>
      {stale}
      <Page data={data} theme={theme} navigation={navigation} caps={caps} here={here} back={back} onOpenTask={onOpenTask} onExpand={onExpand} onDeleted={onDeleted} onView={setView} onClose={onClose} focus={focus} startError={startError} />
      {caps.compact ? <DockOutlet background={colors.surface0} borderColor={colors.border} /> : null}
    </View>
  );
}

function Page({
  data,
  theme,
  navigation,
  caps,
  here,
  back,
  onOpenTask,
  onExpand,
  onDeleted,
  onView,
  onClose,
  focus,
  startError,
}: PaneOptions & {
  data: Detail;
  theme: PluginTheme;
  navigation: Navigation | undefined;
  caps: Caps;
  here?: string;
  back: Back;
  onOpenTask: (id: string) => void;
  onExpand: (opts: { tab: DocTab; edit?: boolean }) => void;
  onDeleted: () => void;
  onView: (view: SubView) => void;
}) {
  const { colors } = theme;
  const { compact } = caps;
  const refresh = useRefreshAll();
  const track = useTracks().find(data.task.trackId);
  const step = track && findStep(track, data.task.stepId);
  const [menu, setMenu] = useState(false);
  const moreButton = useRef<View>(null);
  const { task, agents, events, attachments, snapshot, hooks, suggestions } = data;
  const move = useYourMove(task, agents, events, true);
  const uploads = useUpload({ kind: "task", id: task.id });
  const files: DocFiles = { owner: { kind: "task", id: task.id }, list: attachments, playVideo: caps.canPlayVideo };
  const report = latestReport(task, agents);
  const reporter = reportSource(task, agents, sessionLabels(agents, track));
  const description = plainText(task.description).trim().split("\n")[0] ?? "";
  const latest = events[0];
  const archived = !!task.archivedAt;
  // An archived task is read-only: everything but Your move and More is dimmed and can't be pressed.
  const readOnly = archived ? ({ opacity: 0.5, pointerEvents: "none" } as const) : null;
  // What the panel can open: nothing without a host that navigates, or once the workspace is cleaned up.
  const workspace = navigation && task.workspaceId ? { navigation, id: task.workspaceId } : null;
  // Your move's Open. Beside that session already, it does nothing.
  const open = (agentId: string) => {
    if (workspace && agentId !== here) openTaskSession(workspace.navigation, { workspaceId: workspace.id, agentId }, { compact });
  };
  const more = (
    <View ref={moreButton} collapsable={false}>
      <IconButton theme={theme} icon="Ellipsis" hint="More" bare aria-haspopup="menu" aria-expanded={menu} onPress={() => setMenu(!menu)} />
    </View>
  );

  return (
    <>
      {/* Outside the scroll, so it stays put. 36 high, so in a panel its line meets the line under Paseo's tab row beside it. */}
      <View style={{ paddingHorizontal: SPACE.sm, minHeight: compact ? 56 : 36, justifyContent: "center", borderBottomWidth: 1, borderBottomColor: colors.border }}>
        {onClose ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: SPACE.xs }}>
            {more}
            <IconButton theme={theme} icon="X" hint="Close" bare onPress={onClose} />
          </View>
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, minHeight: 24 }}>
            <View style={{ flex: 1 }}>{back ? <BackLink theme={theme} back={back} /> : null}</View>
            {more}
          </View>
        )}
        {menu ? <MoreMenu task={task} theme={theme} anchor={moreButton} scriptStep={!!step && isScriptStep(step)} pane={!!onClose} onView={(v) => (setMenu(false), onView(v))} onClose={() => setMenu(false)} onChanged={refresh} onDeleted={onDeleted} /> : null}
      </View>
      <ScrollView testID="task-page-scroll" style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: SPACE.xl }}>
      <View style={{ padding: SPACE.lg, gap: SPACE.xl }}>
      <View style={{ gap: SPACE.md, zIndex: 9 }}>
        <View style={[{ gap: SPACE.sm }, readOnly]}>
          <Breadcrumb task={task} theme={theme} onOpenTask={onOpenTask} step={false} />
          <Title title={task.title} theme={theme} compact={compact} />
          <SessionSwitcher
            task={task}
            agents={agents}
            theme={theme}
            tone={archived ? "idle" : ballTone(task.ball.state)}
            here={here}
            needsYou={move.waitingAgentId}
            onOpen={workspace ? (agentId) => openTaskSession(workspace.navigation, { workspaceId: workspace.id, agentId }, { compact }) : undefined}
            onOpenWorkspace={workspace ? () => workspace.navigation.openWorkspace({ workspaceId: workspace.id }) : undefined}
          />
          <PrLine task={task} theme={theme} icon snapshot={snapshot} />
        </View>
      </View>

      {/* The decision block sits a little wider than the text column, as the page's one container. */}
      <View style={{ marginHorizontal: -SPACE.xs }}>
        <YourMove task={task} agents={agents} events={events} snapshot={snapshot} theme={theme} files={files} offerStart hooks={hooks} here={here} onOpen={workspace ? open : undefined} onExpand={(tab) => onExpand({ tab })} focus={focus === "reply" && !compact ? "reply" : undefined} onChanged={refresh} />
      </View>
      {startError ? <ErrorText theme={theme} error={`Task created, but ${(track && firstStep(track)?.name) ?? "its first step"} didn't start: ${startError}`} /> : null}

      <View style={[{ gap: SPACE.xl }, readOnly]}>
        {/* A plan's report is the decision itself, in Your move, as a finished script run's output is; until then the report is an earlier step's. */}
        {report && move.kind !== "plan" && !(move.kind === "script" && task.deploy?.kind === "script" && task.deploy.state !== "running") ? (
          <PanelSection theme={theme} title="Latest report" meta={reporter.label} right={reporter.at ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{reporter.at}</Text> : null}>
            <Markdown source={report.message} theme={theme} files={files} collapsedLines={6} inlineToggle={false} />
            <View style={{ flexDirection: "row" }}>
              <QuietLink theme={theme} label="See more" hint="Read the full report" onPress={() => onExpand({ tab: "report" })} />
            </View>
          </PanelSection>
        ) : null}
        {/* An unfinished wrap-up lists its steps in Your move (WrapUpMove). */}
        {task.stepId === DONE.id && hooks.length > 0 && !(move.kind === "wrapup" && task.wrapup && task.wrapup.state !== "done") ? (
          <PanelSection theme={theme} title="Checks" right={<ChecksSummary theme={theme} hooks={hooks} />}>
            <HookList hooks={hooks} theme={theme} files={files} />
          </PanelSection>
        ) : null}
        <SuggestedFollowUps suggestions={suggestions} theme={theme} onOpenTask={onOpenTask} />
        <View style={{ borderBottomWidth: 1, borderBottomColor: colors.border }}>
          <DisclosureRow theme={theme} title="Definition" summary={description || "No definition yet"} onPress={() => onView("definition")}>
            {null}
          </DisclosureRow>
          <DisclosureRow
            theme={theme}
            title="Attachments"
            count={attachments.length}
            right={caps.canPickFiles ? <LinkButton theme={theme} muted label="Attach" hint="Attach a file" onPress={() => void pickFiles().then((picked) => picked.forEach((f) => void uploads.upload(f)))} /> : null}
          >
            <AttachmentList owner={{ kind: "task", id: task.id }} files={attachments} theme={theme} caps={caps} uploads={uploads} />
          </DisclosureRow>
          <ModelsSection task={task} theme={theme} />
          <DisclosureRow theme={theme} title="Timeline" count={events.length} summary={latest ? `${latest.summary} · ${timeAgo(latest.at)}` : null}>
            <Timeline events={events} theme={theme} navigation={navigation} onOpenTask={onOpenTask} links={false} />
          </DisclosureRow>
        </View>
      </View>
      </View>
      </ScrollView>
    </>
  );
}

/** "3 passed", "1 failed" or "1 of 3 done", beside Checks. */
function ChecksSummary({ theme, hooks }: { theme: PluginTheme; hooks: readonly HookRow[] }) {
  const { colors } = theme;
  const failed = hooks.filter((h) => h.state === "failed").length;
  const done = hooks.filter((h) => h.state === "done").length;
  const [text, color] = failed ? [`${failed} failed`, colors.statusDanger] : done === hooks.length ? [`${done} passed`, colors.statusSuccess] : [`${done} of ${hooks.length} done`, colors.foregroundMuted];
  return <Text style={{ color, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>{text}</Text>;
}

/** Who wrote the latest report and when: the waiting session for the ball's words, else the newest reporter. */
function reportSource(task: TaskView, agents: readonly TaskAgentView[], labels: Map<string, string>): { label: string | undefined; at: string | null } {
  const fromBall = !!(task.ball.message?.trim() || task.ball.questions.length > 0);
  const agent = fromBall
    ? agents.find((a) => a.agentId === task.currentAgentId)
    : [...agents].filter((a) => a.report?.message.trim()).sort((a, b) => (b.reportAt ?? "").localeCompare(a.reportAt ?? ""))[0];
  return { label: agent ? labels.get(agent.agentId) : undefined, at: timeAgo(fromBall ? task.ball.since : (agent?.reportAt ?? null)) };
}

/** ‹ Tasks, or ‹ KEY back to this session's own task. */
function BackLink({ theme, back }: { theme: PluginTheme; back: NonNullable<Back> }) {
  const compact = useContext(Compact);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={back.hint}
      onPress={back.onPress}
      hitSlop={compact ? { top: 12, bottom: 12, left: 8, right: 8 } : undefined}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.xs, alignSelf: "flex-start", opacity: pressed ? 0.6 : 1 })}
    >
      <Icon name="ChevronLeft" size={16} color={theme.colors.foregroundMuted} />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.row, fontWeight: WEIGHT.medium }}>{"label" in back ? back.label : <OwnTaskKey taskId={back.ownTaskId} />}</Text>
    </Pressable>
  );
}

/** This session's own task's key, for the back link while a linked task is shown. */
function OwnTaskKey({ taskId }: { taskId: string }) {
  return <>{useTaskDetail(taskId).data?.task.key ?? "Back"}</>;
}

/** The panel's title: clamped to two lines, opening on a tap; it wraps on a phone. */
function Title({ title, theme, compact }: { title: string; theme: PluginTheme; compact: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const style = { color: theme.colors.foreground, fontWeight: WEIGHT.semibold, fontSize: compact ? TYPE.page : TYPE.title, lineHeight: compact ? 26 : 22 };
  if (compact) return <Text style={style}>{title}</Text>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={() => setExpanded(!expanded)}>
      <Text style={style} numberOfLines={expanded ? undefined : 2}>
        {title}
      </Text>
    </Pressable>
  );
}

/** A section of the page: a 12/600 muted label (with a count, a muted meta, or a link on the right), then its content. No box. */
function PanelSection({ theme, title, count, meta, right, children }: { theme: PluginTheme; title: string; count?: number; meta?: string; right?: ReactNode; children: ReactNode }) {
  const muted = theme.colors.foregroundMuted;
  return (
    <View style={{ gap: SPACE.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
        <Text style={{ color: muted, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>{title}</Text>
        {count !== undefined ? <CountPill theme={theme} count={count} /> : null}
        {meta ? (
          <Text style={{ color: muted, fontSize: TYPE.meta, flex: 1 }} numberOfLines={1}>
            {`· ${meta}`}
          </Text>
        ) : (
          <View style={{ flex: 1 }} />
        )}
        {right}
      </View>
      {children}
    </View>
  );
}

/**
 * More (decision 62): the panel's occasional tools, nothing that appears anywhere else. New session…, Move to
 * step… and New follow-up… open their sub-view or the board; Archive is one click; Delete task… confirms in
 * place. An archived task's More holds only Delete task…. A `Menu` under the ⋯, right edges aligned (decision 78).
 */
function MoreMenu({
  task,
  theme,
  anchor,
  scriptStep,
  pane,
  onView,
  onClose,
  onChanged,
  onDeleted,
}: {
  task: TaskView;
  theme: PluginTheme;
  anchor: RefObject<View | null>;
  /** The server runs a script step's script for any session started there and ignores the composer, so New session… isn't offered. */
  scriptStep: boolean;
  /** On the board, New follow-up's draft opens over it; beside a session, it opens the board. */
  pane: boolean;
  onView: (view: SubView) => void;
  onClose: () => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const { colors } = theme;
  const [deleting, setDeleting] = useState(false);
  const archiving = useArchive(task, () => {
    onClose();
    onChanged();
  });
  const deploying = runsInProject(task);
  return (
    // The confirm strip draws its own box, so the menu's panel steps aside for it.
    <Menu theme={theme} label={`${task.key} actions`} anchor={anchor} align="end" width={260} bare={deleting} onClose={onClose}>
      {deleting ? (
        <DeleteTask task={task} theme={theme} confirmFirst onCancel={() => setDeleting(false)} onDeleted={onDeleted} />
      ) : (
        <>
          {task.archivedAt ? null : (
            <>
              {scriptStep ? null : <MenuItem theme={theme} icon="SquareTerminal" label="New session…" onPress={() => onView("session")} />}
              <MenuItem theme={theme} icon="ArrowRightLeft" label="Move to step…" disabled={deploying} onPress={() => onView("move")} />
              <NewFollowUp task={task} theme={theme} panel={!pane} render={(start) => <MenuItem theme={theme} icon="FilePlus" label="New follow-up…" onPress={start} />} />
              <View style={{ height: 1, backgroundColor: colors.border, marginVertical: SPACE.xs, marginHorizontal: SPACE.sm }} />
              <MenuItem theme={theme} icon="Archive" label={archiving.isPending ? "Archiving…" : "Archive"} disabled={archiving.isPending} onPress={() => archiving.mutate()} />
            </>
          )}
          <MenuItem theme={theme} icon="Trash2" label="Delete task…" danger onPress={() => setDeleting(true)} />
          {archiving.error ? (
            <View style={{ paddingHorizontal: SPACE.md, paddingTop: SPACE.xs }}>
              <ErrorText theme={theme} error={archiving.error} />
            </View>
          ) : null}
        </>
      )}
    </Menu>
  );
}

/** A tool from More, in place of the page: `‹ KEY` back, a centred title, and its own primary at its end. No decision on screen. */
function SubViewPage({ view, data, theme, caps, stale, onBack }: { view: SubView; data: Detail; theme: PluginTheme; caps: Caps; stale: ReactNode; onBack: () => void }) {
  const { task, agents } = data;
  const refresh = useRefreshAll();
  const { colors } = theme;
  if (view === "definition") {
    return (
      <View style={{ flex: 1 }}>
        <TaskDocView taskId={task.id} theme={theme} caps={caps} subView onBack={onBack} />
      </View>
    );
  }
  const runningHere = agents.some((a) => a.stepId === task.stepId && (a.state === "working" || a.state === "permission"));
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: SPACE.lg, gap: SPACE.md }}>
      <SubViewHeader theme={theme} back={task.key} title={view === "session" ? "New session" : "Move to step"} onBack={onBack} />
      {stale}
      {view === "session" ? (
        <SessionComposer task={task} theme={theme} onChanged={refresh} onStarted={onBack} />
      ) : (
        <MoveTo task={task} theme={theme} runningHere={runningHere} onChanged={refresh} onMoved={onBack} primary />
      )}
    </ScrollView>
  );
}

/** The panel while its task loads: blocks in the page's real shape, so nothing jumps when it arrives. */
export function PanelSkeleton({ theme, onClose }: { theme: PluginTheme; onClose?: () => void }) {
  const block = (height: number, width: number | `${number}%` = "100%") => <View style={{ height, width, borderRadius: 6, backgroundColor: theme.colors.surface2 }} />;
  return (
    <View accessibilityLabel="Loading the task" style={{ flex: 1, padding: SPACE.lg, gap: SPACE.xl }}>
      {onClose ? <CloseRow theme={theme} onClose={onClose} /> : null}
      <View style={{ gap: SPACE.md }}>
        {block(16, 120)}
        {block(12, "60%")}
        {block(20, "90%")}
        {block(4)}
      </View>
      <View style={{ gap: SPACE.md, padding: SPACE.md, borderRadius: 10, backgroundColor: theme.colors.surface1 }}>
        {block(12, "40%")}
        {block(16, "80%")}
        {block(40)}
      </View>
      <View style={{ gap: SPACE.sm }}>
        {block(12, 100)}
        {block(48)}
      </View>
    </View>
  );
}

/** The panel when its task can't be read: what failed, and Try again. */
function PanelError({ theme, taskKey, error, retrying, onRetry, onClose }: { theme: PluginTheme; taskKey: string | null; error: unknown; retrying: boolean; onRetry: () => void; onClose?: () => void }) {
  const { colors } = theme;
  return (
    <View style={{ flex: 1, padding: SPACE.lg, gap: SPACE.md, alignItems: "flex-start" }}>
      {onClose ? <CloseRow theme={theme} onClose={onClose} /> : null}
      <Icon name="TriangleAlert" size={20} color={colors.statusDanger} />
      <Text style={{ color: colors.foreground, fontSize: TYPE.body, fontWeight: WEIGHT.semibold }}>{`Couldn't load ${taskKey ?? "the task"}`}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{errorMessage(error)}</Text>
      <Button theme={theme} label="Try again" pending={retrying ? "Trying again…" : undefined} onPress={onRetry} />
    </View>
  );
}

/** The pane's Close while there's no page to put it on. */
function CloseRow({ theme, onClose }: { theme: PluginTheme; onClose: () => void }) {
  return (
    <View style={{ alignSelf: "stretch", flexDirection: "row", justifyContent: "flex-end" }}>
      <IconButton theme={theme} icon="X" hint="Close" bare onPress={onClose} />
    </View>
  );
}
