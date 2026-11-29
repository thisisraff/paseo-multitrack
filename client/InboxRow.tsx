import type { PluginTheme } from "@getpaseo/plugin";
import { memo, useContext, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { plainText } from "../shared/plain-text.ts";
import { questionSummary } from "../shared/questions.ts";
import { reasonLabel, waitLabel } from "../shared/reason-label.ts";
import { fitsRow, requestLine } from "../shared/request-text.ts";
import type { CardView } from "../shared/rpc.ts";
import { timeAgo } from "../shared/time.ts";
import { stepLabel, findStep, isHumanStep, isScriptStep } from "../shared/tracks.ts";
import { WrapupActions } from "./Delivered.tsx";
import { RequestButtons } from "./RequestAnswer.tsx";
import { useApprove, useRefreshAll } from "./hooks.ts";
import { ballColor, ballTone } from "./style.ts";
import { useTracks } from "./tracks.ts";
import { Button, Compact, ErrorText, IconButton, OPEN_SESSION_ICON, type PressState, SPACE, StatusMark, TYPE, WEIGHT } from "./ui.tsx";

/** Park's "Zzz", drawn in Lucide's style: the alarm clock read as an alert, so it only marks Unpark ("wake it up"). */
const ZZZ_ICON = {
  svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 14h7l-7 7h7"/><path d="M12 8h5l-5 5h5"/><path d="M19 3h3l-3 3h3"/></svg>',
};

/** The reason label's column on a desktop row, so titles line up. */
const LABEL_WIDTH = 84;

/**
 * What a Needs you row previews: a permission request's tool and its text on one line, the first pending question with how
 * many more, else the first line of the ball's message.
 */
export function inboxPreview(task: Pick<CardView, "ball">): string | null {
  const { request } = task.ball;
  if (request?.kind === "permission" && (request.tool || request.summary)) return [request.tool, request.summary && requestLine(request.summary)].filter(Boolean).join(" · ");
  const { lines: [first], more } = questionSummary(task.ball.questions, 1);
  if (first) return more > 0 ? `${first} (+${more})` : first;
  return task.ball.message ? (plainText(task.ball.message).split("\n")[0] ?? null) : null;
}

/**
 * One task under Needs you (decision 3): why it waits on you, the title and where it is, a preview,
 * how long, and the one action to take, filled (decision 12). On a phone the parts stack.
 * Memoized, and its handlers take the task, so the board can pass the same ones to every row and a
 * poll re-renders only the rows whose task changed.
 */
export const InboxRow = memo(function InboxRow({
  task,
  theme,
  open,
  onOpen: openTask,
  onAnswer: answerTask,
  onOpenSession: openTaskSession,
  onOpenWorkspace: openTaskWorkspace,
  onTogglePark: togglePark,
  stacked = false,
  flushBottom = false,
  showProject = false,
}: {
  task: CardView;
  theme: PluginTheme;
  /** Its detail is open beside the board. */
  open: boolean;
  onOpen: (task: CardView) => void;
  /** Opens the task at its reply form. */
  onAnswer: (task: CardView) => void;
  onOpenSession?: (task: CardView) => void;
  onOpenWorkspace?: (task: CardView) => void;
  /** Parks or unparks the task: the Tasks page's snooze button, last in the row's actions. */
  onTogglePark?: (task: CardView) => void;
  /**
   * For the sidebar's popover, about 420 px wide: the title on its own lines, then the reason, key,
   * place and time, a permission request's preview, and only the actions that need no navigation, since the row opens the task.
   */
  stacked?: boolean;
  /** No padding under a stacked row, for the last row of a container that pads its own edge. */
  flushBottom?: boolean;
  /** Tasks from more than one project are shown: name the task's after where it is, as the board's rows do. */
  showProject?: boolean;
}) {
  const onOpen = () => openTask(task);
  const onAnswer = () => answerTask(task);
  const onOpenSession = openTaskSession && (() => openTaskSession(task));
  const onOpenWorkspace = openTaskWorkspace && (() => openTaskWorkspace(task));
  const { colors } = theme;
  const compact = useContext(Compact);
  const track = useTracks().find(task.trackId);
  const label = reasonLabel(task, track) ?? task.ball.reason;
  const where = `${track?.name ?? task.trackId} › ${stepLabel(track, task.stepId)}${showProject ? ` · ${task.projectName}` : ""}`;
  const preview = inboxPreview(task);
  // Allow is one click on such a row, so what it allows is never clipped.
  const whole = task.ball.request?.kind === "permission" && fitsRow(task.ball.request);
  const since = timeAgo(task.ball.since);
  const labelColor = ballColor(task.ball.state, theme);
  const ownActions = <Actions task={task} theme={theme} onOpen={onOpen} onAnswer={onAnswer} onOpenSession={onOpenSession} onOpenWorkspace={onOpenWorkspace} inPlace={stacked} />;
  // After whatever the row's actions are, so it comes last in every kind of row. On a phone the actions keep the free width.
  const actions = togglePark ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
      <View style={compact ? { flex: 1 } : undefined}>{ownActions}</View>
      <IconButton theme={theme} icon={task.parked ? "AlarmClock" : ZZZ_ICON} hint={task.parked ? "Unpark" : "Park"} outlinedAccent={task.parked} tooltip onPress={() => togglePark(task)} size={compact ? { width: 44, height: 40 } : undefined} />
    </View>
  ) : (
    ownActions
  );
  // A parked row keeps all its actions; dimming only says it's set aside.
  const dim = task.parked ? 0.6 : 1;
  const muted = { color: colors.foregroundMuted, fontSize: compact ? TYPE.row : TYPE.meta };

  if (stacked) {
    return (
      <View testID={`inbox-row-${task.id}`} style={{ paddingHorizontal: compact ? SPACE.lg : SPACE.md, paddingTop: compact ? SPACE.md : SPACE.sm, paddingBottom: flushBottom ? 0 : compact ? SPACE.md : SPACE.sm, gap: SPACE.sm }}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${task.title}, ${task.ball.reason}`} onPress={onOpen} style={({ pressed }: PressState) => ({ gap: SPACE.xs, opacity: pressed ? 0.7 : 1 })}>
          <Text style={{ color: colors.foreground, fontSize: compact ? TYPE.body : TYPE.row, fontWeight: WEIGHT.medium, ...(compact ? { lineHeight: 20 } : {}) }} numberOfLines={2}>
            {task.title}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
            <StatusMark theme={theme} tone={ballTone(task.ball.state)} size={12} />
            <Text style={{ ...muted, flexShrink: 1 }} numberOfLines={1}>
              <Text style={{ color: labelColor, fontWeight: WEIGHT.semibold }}>{label}</Text>
              {` · ${task.key} · ${where}${since ? ` · ${since}` : ""}`}
            </Text>
          </View>
          {task.ball.request?.kind === "permission" && preview ? (
            <Text style={muted} numberOfLines={whole ? undefined : 3}>
              {preview}
            </Text>
          ) : null}
        </Pressable>
        {actions}
      </View>
    );
  }

  if (compact) {
    return (
      <View testID={`inbox-row-${task.id}`} style={{ opacity: dim, backgroundColor: open ? colors.surface2 : "transparent", paddingHorizontal: SPACE.lg, paddingVertical: SPACE.md, gap: SPACE.sm }}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${task.title}, ${task.ball.reason}`} onPress={onOpen} style={({ pressed }) => ({ gap: SPACE.xs, opacity: pressed ? 0.7 : 1 })}>
          <Text style={muted} numberOfLines={1}>
            <Text style={{ color: labelColor, fontWeight: WEIGHT.semibold }}>{label}</Text>
            {` · ${where}${since ? ` · ${since}` : ""}`}
          </Text>
          <Text style={{ color: colors.foreground, fontSize: TYPE.body, fontWeight: WEIGHT.medium, lineHeight: 20 }} numberOfLines={2}>
            {task.title}
          </Text>
          {preview ? (
            <Text style={muted} numberOfLines={whole ? undefined : 1}>
              {preview}
            </Text>
          ) : null}
        </Pressable>
        {actions}
      </View>
    );
  }

  return (
    <View
      testID={`inbox-row-${task.id}`}
      style={{ opacity: dim, flexDirection: "row", alignItems: "center", gap: SPACE.md, paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm, minHeight: 54, backgroundColor: open ? colors.surface2 : "transparent" }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${task.title}, ${task.ball.reason}`}
        onPress={onOpen}
        style={({ pressed }: PressState) => ({ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: SPACE.md, opacity: pressed ? 0.7 : 1 })}
      >
        <View style={{ width: LABEL_WIDTH, flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
          <StatusMark theme={theme} tone={ballTone(task.ball.state)} size={12} />
          <Text style={{ color: labelColor, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold, flexShrink: 1 }} numberOfLines={1}>
            {label}
          </Text>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: SPACE.xs }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: SPACE.sm }}>
            <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium, flexShrink: 1 }} numberOfLines={1}>
              {task.title}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, flexShrink: 0 }}>{task.key}</Text>
          </View>
          <Text style={muted} numberOfLines={1}>
            {preview && !whole ? `${where} · ${preview}` : where}
          </Text>
          {preview && whole ? <Text style={muted}>{preview}</Text> : null}
        </View>
        {since ? <Text style={{ ...muted, flexShrink: 0 }}>{since}</Text> : null}
      </Pressable>
      {actions}
    </View>
  );
});

/**
 * The row's actions: one filled, plus the Open session icon. Approvals get Approve + Review, a Done
 * task's list its own buttons, permission requests that fit the row Allow + Deny, longer ones Review request, plan approvals Review plan (each with a waiting
 * Done action's Skip), questions the tracker can answer Answer, human steps Review; the rest open their session.
 * `inPlace` keeps only the actions that need no navigation.
 */
function Actions({
  task,
  theme,
  onOpen,
  onAnswer,
  onOpenSession,
  onOpenWorkspace,
  inPlace,
}: {
  task: CardView;
  theme: PluginTheme;
  onOpen: () => void;
  onAnswer: () => void;
  onOpenSession?: () => void;
  onOpenWorkspace?: () => void;
  inPlace: boolean;
}) {
  const compact = useContext(Compact);
  const track = useTracks().find(task.trackId);
  const step = track && findStep(track, task.stepId);
  const icon = onOpenSession ? (
    <IconButton theme={theme} icon={OPEN_SESSION_ICON} hint={`Open the session for ${task.title}`} onPress={onOpenSession} size={compact ? { width: 44, height: 40 } : undefined} />
  ) : null;
  const wrap = (children: ReactNode) => <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE.sm, flexShrink: 0 }}>{children}</View>;
  // On a phone the filled action takes the row's free width.
  const grow = (button: ReactNode) => (compact ? <View style={{ flex: 1 }}>{button}</View> : button);

  // A wait the agent went back into after reporting comes before its approval, as in reasonLabel.
  if (task.gate === "approval" && !waitLabel(task.ball.reason, task.ball.questions.length > 0)) return <QuickApprove task={task} theme={theme} onReview={inPlace ? undefined : onOpen} icon={icon} grow={grow} />;
  // A Done action's agent can ask again after it needed you: its list can still be skipped, and without onOpenSession these buttons are Skip alone.
  const skip = task.wrapup?.state === "needs_you" ? <WrapupActions task={task} theme={theme} /> : null;
  const { request } = task.ball;
  if (request?.kind === "permission" && fitsRow(request)) {
    return (
      <RequestButtons task={task} theme={theme} grow={grow}>
        {icon}
        {skip}
      </RequestButtons>
    );
  }
  // A plan or a long request is answered where it can be read, never in one click from its row.
  if (request && !inPlace) {
    return wrap(
      <>
        {grow(<Button theme={theme} kind="primary" label={request.kind === "plan" ? "Review plan" : "Review request"} fullWidth={compact} onPress={onAnswer} />)}
        {icon}
        {skip}
      </>,
    );
  }
  if (task.wrapup?.state === "held" || task.wrapup?.state === "failed" || task.wrapup?.state === "needs_you") {
    return <WrapupActions task={task} theme={theme} onOpenWorkspace={onOpenWorkspace} onOpenSession={onOpenSession} />;
  }
  if (inPlace) return null;
  if (task.ball.replyTo && task.ball.questions.length > 0) {
    return wrap(
      <>
        {grow(<Button theme={theme} kind="primary" label="Answer" fullWidth={compact} onPress={onAnswer} />)}
        {compact ? <Button theme={theme} label="Review" onPress={onOpen} /> : null}
        {icon}
      </>,
    );
  }
  // A human step or a script step has no session of its own to open.
  if ((step && (isHumanStep(step) || isScriptStep(step))) || !onOpenSession) {
    return wrap(
      <>
        {grow(<Button theme={theme} kind="primary" label="Review" fullWidth={compact} onPress={onOpen} />)}
        {icon}
      </>,
    );
  }
  return wrap(
    <>
      {grow(<Button theme={theme} kind="primary" icon={OPEN_SESSION_ICON} label="Open session" fullWidth={compact} onPress={onOpenSession} />)}
      {compact ? <Button theme={theme} label="Review" onPress={onOpen} /> : null}
    </>,
  );
}

/** Approve straight from the board; anything more (feedback, reject) happens in the task detail. */
function QuickApprove({ task, theme, onReview, icon, grow }: { task: CardView; theme: PluginTheme; onReview?: () => void; icon: ReactNode; grow: (button: ReactNode) => ReactNode }) {
  const compact = useContext(Compact);
  const refresh = useRefreshAll();
  const mutation = useApprove(task, () => refresh());
  return (
    <View style={{ gap: SPACE.xs, flexShrink: 0 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE.sm }}>
        {grow(<Button theme={theme} kind="primary" fullWidth={compact} label={mutation.isPending ? "Approving…" : "Approve"} disabled={mutation.isPending} onPress={() => mutation.mutate()} />)}
        {onReview ? <Button theme={theme} label="Review" onPress={onReview} /> : null}
        {icon}
      </View>
      <ErrorText theme={theme} error={mutation.error} />
    </View>
  );
}
