import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { attachmentListRpc, draftDiscardRpc, eventDetailRpc, taskDeleteRpc, taskRefreshPrRpc, taskUnarchiveRpc, type TaskEventView, type TaskView } from "../shared/rpc.ts";
import type { PullRequest } from "../shared/pull-request.ts";
import { saysNoQaSetting } from "../shared/qa.ts";
import type { Snapshot } from "../shared/snapshot.ts";
import { prKeptFresh } from "../shared/pull-request.ts";
import { usePrChecks } from "./PrChecks.tsx";
import { timeAgo } from "../shared/time.ts";
import { stepLabel, defaultTrack, DONE } from "../shared/tracks.ts";
import { useAcknowledge } from "./acknowledge.ts";
import { copyToClipboard } from "./copy.ts";
import { openBoard, openTrackerSettings } from "./host.ts";
import { useArchive, useRefreshAll } from "./hooks.ts";
import { newTaskDraft } from "./new-task-draft.ts";
import { pendingUploads } from "./pending-uploads.ts";
import { PrChip } from "./PrChip.tsx";
import { prLabel } from "../shared/pull-request.ts";
import { useTracks } from "./tracks.ts";
import { MONO } from "./markdown/Markdown.tsx";
import { Button, Compact, ConfirmStrip, DiffSize, ErrorText, IconButton, LinkButton, MergesLabel, type PressState, SPACE, TOUCH_TARGET, TYPE, WEIGHT } from "./ui.tsx";

type Host = Pick<PluginSurfaceProps, "theme" | "navigation">;

// The task detail's pieces shared by the board's pane, the Task panel and the doc view.

/** Events that point at another task or a session open it, while it still exists; a URL (the task's PR) opens in the browser. */
export function EventSummary({ event, theme, navigation, onOpenTask }: { event: TaskEventView; theme: Host["theme"]; navigation: Host["navigation"]; onOpenTask?: (id: string) => void }) {
  const { link } = event;
  const open =
    link?.openable && link.kind === "task" && onOpenTask
      ? () => onOpenTask(link.id)
      : link?.openable && link.kind === "agent" && navigation
        ? () => navigation.openAgent({ agentId: link.id })
        : link?.openable && link.kind === "url"
          ? () => void openExternalUrl(link.id).catch(() => undefined)
          : null;
  if (!open) {
    return <Text style={{ color: link ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: TYPE.row, flex: 1 }}>{event.summary}</Text>;
  }
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={event.summary} onPress={open} style={{ flex: 1 }}>
      <Text style={{ color: theme.colors.accent, fontSize: TYPE.row, textDecorationLine: "underline" }}>{event.summary}</Text>
    </Pressable>
  );
}

/** How long "Copied" (or "Couldn't copy") reads in the key's place after a press. */
const COPIED_MS = 2000;

/** The task key (FEAT-12), the handle you use for the task in chat. Pressing it copies it, and it reads "Copied" for a moment; the text is selectable too. */
export function KeyChip({ taskKey, theme }: { taskKey: string; theme: Host["theme"] }) {
  const { colors } = theme;
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    copyToClipboard(taskKey).then(
      () => setCopied("copied"),
      () => setCopied("failed"),
    );
  };
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Copy ${taskKey}`} onPress={copy} hitSlop={6} style={({ pressed }: PressState) => ({ opacity: pressed ? 0.6 : 1 })}>
      <Text selectable style={{ color: copied === "failed" ? colors.statusWarning : colors.foregroundMuted, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>
        {copied === "copied" ? "Copied" : copied === "failed" ? "Couldn't copy" : taskKey}
      </Text>
    </Pressable>
  );
}

/**
 * "FEAT-12 · Feature › Build · paseo-app", then where it came from (a follow-up's origin task opens with `onOpenTask`),
 * then the task's PR and Refresh for tasks with their own worktree.
 */
export function Meta({ task, theme, onOpenTask, snapshot }: { task: TaskView; theme: Host["theme"]; onOpenTask?: (id: string) => void; snapshot?: Snapshot | null }) {
  return (
    <View style={{ gap: SPACE.sm }}>
      <Breadcrumb task={task} theme={theme} onOpenTask={onOpenTask} />
      <PrLine task={task} theme={theme} snapshot={snapshot} />
    </View>
  );
}

function mutedMeta(theme: Host["theme"], compact: boolean) {
  return { color: theme.colors.foregroundMuted, fontSize: compact ? TYPE.row : TYPE.meta };
}

/** "FEAT-12 · Feature › Build · paseo-app" and where it came from: where the task is, muted; the key copies on a press. */
export function Breadcrumb({ task, theme, onOpenTask, step = true }: { task: TaskView; theme: Host["theme"]; onOpenTask?: (id: string) => void; /** The panel's flow strip shows the step instead. */ step?: boolean }) {
  const compact = useContext(Compact);
  const track = useTracks().find(task.trackId);
  return (
    <View style={{ flex: 1, flexDirection: "row", alignItems: "baseline", gap: SPACE.sm }}>
      <KeyChip taskKey={task.key} theme={theme} />
      <Text style={[mutedMeta(theme, compact), { flex: 1 }]}>
        · {track?.name ?? task.trackId}
        {track?.merges ? (
          <>
            {" ("}
            <MergesLabel theme={theme} />
            {")"}
          </>
        ) : null}
        {step ? ` › ${stepLabel(track, task.stepId)}` : ""} · {task.projectName}
        {task.origin?.taskId ? " · " : task.origin ? ` · from “${task.origin.title}”` : ""}
        {task.origin?.taskId ? <OriginLink origin={task.origin} theme={theme} onOpenTask={onOpenTask} /> : null}
      </Text>
    </View>
  );
}

/** The task's PR and Refresh, for tasks with their own worktree. Once cleanup removed the worktree, the PR alone, so a Done task keeps its link. */
export function PrLine({ task, theme, icon = false, snapshot }: { task: TaskView; theme: Host["theme"]; /** The panel's ↻: refresh as an icon beside the chip, and the PR's checks at the line's end. */ icon?: boolean; /** The Delivered snapshot, whose PR stands in when the task has none. */ snapshot?: Snapshot | null }) {
  const compact = useContext(Compact);
  const track = useTracks().find(task.trackId);
  const refreshPr = useRpc(taskRefreshPrRpc);
  const refresh = useRefreshAll();
  const lookup = useMutation({ mutationFn: () => refreshPr({ id: task.id }), onSuccess: refresh });
  const hasWorktree = track?.workspace === "worktree" && task.workspaceId !== null;
  const muted = mutedMeta(theme, compact);
  const shot = snapshot?.pr;
  const delivered: PullRequest | null = task.pr ?? (shot && shot.number !== null ? { ...shot, number: shot.number } : null);
  const showsConflicts = !!task.prConflictsWith && prKeptFresh(task);
  const chip = (pr: PullRequest) => (icon ? <QuietPrChip pr={pr} theme={theme} hideOpen={showsConflicts} /> : <PrChip pr={pr} theme={theme} />);
  // In Done, Delivered already says it, from the snapshot.
  const size = task.prSize && !(task.stepId === DONE.id && snapshot?.diff) ? <DiffSize theme={theme} size={task.prSize} style={muted} files={false} /> : null;
  // PR checks aren't kept fresh in Done, so they don't show there.
  const checks = usePrChecks(theme, icon && prKeptFresh(task) ? task.prChecks : []);
  // Only reports: the rebase is the human step's action (HumanStep), so this chip is the same in every step.
  const conflicts = showsConflicts ? (
    <View
      accessible
      accessibilityRole="text"
      accessibilityLabel={`Conflicts with ${task.prConflictsWith}`}
      style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs, minHeight: compact ? TOUCH_TARGET : 28, paddingHorizontal: SPACE.sm, borderRadius: 6, backgroundColor: theme.colors.surface1 }}
    >
      <Icon name="TriangleAlert" size={12} color={theme.colors.statusWarning} />
      <Text style={{ color: theme.colors.statusWarning, fontSize: TYPE.meta }}>Conflicts</Text>
    </View>
  ) : null;
  if (!hasWorktree && delivered) {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, flexWrap: "wrap" }}>
        {chip(delivered)}
        {size}
      </View>
    );
  }
  if (!hasWorktree && !lookup.error && !lookup.data?.error) return null;
  return (
    <View style={{ gap: SPACE.sm }}>
      {hasWorktree ? (
        <View style={{ gap: SPACE.xs }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: icon ? SPACE.xs : SPACE.md, flexWrap: "wrap" }}>
            {task.pr ? chip(task.pr) : <Text style={muted}>No PR yet</Text>}
            {icon ? (
              <IconButton theme={theme} icon="RotateCw" hint="Look up the task's PR on GitHub now" bare disabled={lookup.isPending} size={{ width: 24, height: 24 }} onPress={() => lookup.mutate()} />
            ) : null}
            {icon ? null : <LinkButton
              theme={theme}
              label={lookup.isPending ? "Refreshing…" : "↻ Refresh"}
              hint="Look up the task's PR on GitHub now"
              onPress={() => !lookup.isPending && lookup.mutate()}
            />}
            {size}
            {/* Keeps the chips at the line's end, on a wrapped row too, so the checks' rows hang under them. */}
            {conflicts || checks.chip ? (
              <View style={{ flexGrow: 1, flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: SPACE.xs }}>
                {conflicts}
                {checks.chip}
              </View>
            ) : null}
          </View>
          {checks.rows}
        </View>
      ) : null}
      <ErrorText theme={theme} error={lookup.error ?? lookup.data?.error} />
    </View>
  );
}

/**
 * The page's PR chip (decision 62): `#42` and its state on surface1, opening the PR. `hideOpen`: the conflicts chip
 * shows, which only an open or draft PR gets, so "open" says nothing and leaving it out keeps the line on one row.
 */
function QuietPrChip({ pr, theme, hideOpen = false }: { pr: PullRequest; theme: Host["theme"]; hideOpen?: boolean }) {
  const { colors } = theme;
  const state = pr.state === "open" ? (hideOpen ? null : "open") : pr.state;
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`${prLabel(pr)}, open on GitHub`}
      onPress={() => void openExternalUrl(pr.url).catch(() => undefined)}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.sm, minHeight: 28, paddingHorizontal: SPACE.sm, borderRadius: 6, backgroundColor: colors.surface1, opacity: pressed ? 0.7 : 1 })}
    >
      <Icon name={pr.state === "merged" ? "GitMerge" : "GitPullRequest"} size={14} color={colors.foregroundMuted} />
      <Text style={{ color: colors.foreground, fontSize: TYPE.meta, fontWeight: WEIGHT.medium }}>{`#${pr.number}`}</Text>
      {state ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{state}</Text> : null}
      <Icon name="ArrowUpRight" size={12} color={colors.foregroundMuted} />
    </Pressable>
  );
}

/** "Follow-up of FEAT-12", linked while that task exists and there's somewhere to open it. */
function OriginLink({ origin, theme, onOpenTask }: { origin: NonNullable<TaskView["origin"]>; theme: Host["theme"]; onOpenTask?: (id: string) => void }) {
  const label = `Follow-up of ${origin.taskKey ?? `“${origin.title}”`}`;
  if (!origin.taskKey || !origin.taskId || !onOpenTask) return <Text>{label}</Text>;
  const id = origin.taskId;
  return (
    <Text accessibilityRole="link" accessibilityLabel={label} onPress={() => onOpenTask(id)} style={{ color: theme.colors.accent, textDecorationLine: "underline" }}>
      {label}
    </Text>
  );
}


export function Timeline({ events, theme, navigation, onOpenTask, links = true }: { events: TaskEventView[]; theme: Host["theme"]; navigation: Host["navigation"]; onOpenTask?: (id: string) => void; /** Off in the panel, where sessions open from their rows only. */ links?: boolean }) {
  const compact = useContext(Compact);
  const [all, setAll] = useState(false);
  const shown = all ? events : events.slice(0, TIMELINE_ROWS);
  const indent = (compact ? 56 : 48) + SPACE.sm;
  return (
    <>
      {shown.map((e) => (
        <TimelineRow key={e.id} event={links ? e : { ...e, link: null }} theme={theme} navigation={navigation} onOpenTask={onOpenTask} indent={indent} />
      ))}
      {events.length > shown.length ? (
        <View style={{ marginLeft: indent, alignItems: "flex-start" }}>
          <Button theme={theme} kind="quiet" label={`Show ${events.length - shown.length} earlier`} onPress={() => setAll(true)} />
        </View>
      ) : null}
    </>
  );
}

/** The newest events the timeline shows before "Show N earlier". */
const TIMELINE_ROWS = 5;

/** One event: when, what, and Output › where it kept long text (a deploy's output), folded until asked for. */
function TimelineRow({ event: e, theme, navigation, onOpenTask, indent }: { event: TaskEventView; theme: Host["theme"]; navigation: Host["navigation"]; onOpenTask?: (id: string) => void; indent: number }) {
  const [open, setOpen] = useState(false);
  const getDetail = useRpc(eventDetailRpc);
  // Outside the tracker's query keys, like attachment bytes: an event's text never changes, so refreshes needn't refetch it.
  const full = useQuery({ queryKey: ["multitrack-event-detail", e.id], queryFn: () => getDetail({ id: e.id }), enabled: open && Boolean(e.longDetail), staleTime: Infinity });
  const detail = e.detail ?? full.data?.detail ?? null;
  return (
    <View style={{ gap: SPACE.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, minHeight: 28 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta, width: indent - SPACE.sm }}>{timeAgo(e.at)}</Text>
        <EventSummary event={e} theme={theme} navigation={navigation} onOpenTask={onOpenTask} />
        {e.detail || e.longDetail ? <Button theme={theme} kind="quiet" label="Output" hint={open ? "Hide output" : "Show output"} icon={open ? "ChevronDown" : "ChevronRight"} onPress={() => setOpen(!open)} /> : null}
      </View>
      {open && detail ? (
        <ScrollView horizontal style={{ marginLeft: indent, backgroundColor: theme.colors.surface1, borderRadius: 6, maxHeight: 400 }}>
          <Text selectable style={{ color: theme.colors.foreground, fontFamily: MONO, fontSize: TYPE.small, padding: SPACE.sm }}>
            {detail}
          </Text>
        </ScrollView>
      ) : null}
      {open && full.error ? (
        <View style={{ marginLeft: indent }}>
          <ErrorText theme={theme} error={full.error} />
        </View>
      ) : null}
      {saysNoQaSetting(e.summary) ? (
        <View style={{ marginLeft: indent }}>
          <LinkButton theme={theme} label="Set up QA recording" hint="Open Multitrack's settings, which has a sample project file" onPress={openTrackerSettings} />
        </View>
      ) : null}
    </View>
  );
}


/** Takes the task off the board, keeping everything. Refused while work runs on it; the error says what to wait for. */
export function ArchiveTask({ task, theme, onArchived }: { task: TaskView; theme: Host["theme"]; onArchived: () => void }) {
  const mutation = useArchive(task, onArchived);
  return (
    <View style={{ gap: SPACE.sm }}>
      <View style={{ flexDirection: "row" }}>
        <Button theme={theme} label={mutation.isPending ? "Archiving…" : "Archive"} hint="Archive" disabled={mutation.isPending} onPress={() => mutation.mutate()} />
      </View>
      <ErrorText theme={theme} error={mutation.error} />
    </View>
  );
}

/**
 * Opens New task on this task's project and track, as its follow-up (decision 67). New task keeps one draft, so one
 * you wrote in or attached files to is replaced only after you confirm; the board shows the draft, and the panel opens
 * the board on it.
 */
export function NewFollowUp({ task, theme, panel, render }: { task: TaskView; theme: Host["theme"]; panel: boolean; /** Draws the trigger (a menu item) in place of the button. */ render?: (start: () => void) => ReactNode }) {
  const tracks = useTracks();
  const discard = useRpc(draftDiscardRpc);
  const listFiles = useRpc(attachmentListRpc);
  const [confirming, setConfirming] = useState(false);
  const seed = () => {
    setConfirming(false);
    // A track that merges on its own takes only tasks created for a PR, so its task's follow-up goes to the default track.
    const own = tracks.find(task.trackId);
    const trackId = (own && !own.merges ? own : defaultTrack(tracks))?.id ?? task.trackId;
    const { replaced } = newTaskDraft.seed({ title: "", description: `Follow-up of ${task.key}`, trackId, projectPath: task.projectPath, originTaskId: task.id });
    if (replaced) void discard({ draftId: replaced }).catch(() => undefined);
    if (panel) openBoard();
  };
  const start = async () => {
    const draft = newTaskDraft.current();
    if (!draft) return seed();
    if (newTaskDraft.hasContent()) return setConfirming(true);
    const owner = { kind: "draft" as const, id: draft.id };
    // Asked fresh: the form's cached list is gone once it's been closed a while. If it can't be read, ask.
    const hasFiles = pendingUploads.count(owner) > 0 || (await listFiles({ owner }).then((r) => r.attachments.length > 0, () => true));
    if (hasFiles) setConfirming(true);
    else seed();
  };
  if (!confirming) {
    return render ? (
      render(() => void start())
    ) : (
      <View style={{ flexDirection: "row" }}>
        <Button theme={theme} label="New follow-up" onPress={() => void start()} />
      </View>
    );
  }
  return (
    <ConfirmStrip
      theme={theme}
      icon="FilePlus"
      question="Replace your draft?"
      consequence="New task keeps one draft: the one you started is discarded."
      verb="Replace draft"
      tone="destroy"
      onConfirm={seed}
      onCancel={() => setConfirming(false)}
    />
  );
}

export function DeleteTask({
  task,
  theme,
  onDeleted,
  confirmFirst = false,
  onCancel,
}: {
  task: TaskView;
  theme: Host["theme"];
  onDeleted: () => void;
  /** Opens straight on the confirmation (chosen from a menu). */
  confirmFirst?: boolean;
  onCancel?: () => void;
}) {
  const remove = useRpc(taskDeleteRpc);
  const [confirming, setConfirming] = useState(false);
  const acknowledge = useAcknowledge();
  const mutation = useMutation({
    mutationFn: () => remove({ id: task.id }),
    onSuccess: () => {
      acknowledge(`Deleted ${task.key}`);
      onDeleted();
    },
  });
  if (!confirming && !confirmFirst) {
    return (
      <View style={{ flexDirection: "row" }}>
        <Button theme={theme} kind="destructive" label="Delete task…" hint="Delete task" onPress={() => setConfirming(true)} />
      </View>
    );
  }
  return (
    <ConfirmStrip
      theme={theme}
      icon="Trash2"
      question={`Delete ${task.key}?`}
      consequence="Sessions and workspace stay in Paseo."
      verb="Delete task"
      tone="destroy"
      busy={mutation.isPending && "Deleting…"}
      error={mutation.error}
      onConfirm={() => mutation.mutate()}
      onCancel={() => (setConfirming(false), onCancel?.())}
    />
  );
}
