import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useContext } from "react";
import { Pressable, Text, View } from "react-native";
import type { CardView } from "../shared/rpc.ts";
import { timeAgo } from "../shared/time.ts";
import { boardSteps, isUnknownStep } from "../shared/board-steps.ts";
import { DONE, type Step, type Track } from "../shared/tracks.ts";
import { useFolds } from "./fold-state.ts";
import { ARCHIVED_OPACITY, ballColor, ballTone } from "./style.ts";
import { FoldToggle, foldDone, gateLabel } from "./TrackBoard.tsx";
import { Compact, SPACE, StatusMark, TOUCH_TARGET, TYPE, WEIGHT } from "./ui.tsx";

/**
 * A track on a compact layout, or on a board the pane squeezes under 640 px (decision 31): its
 * steps stacked as foldable sections of one-line rows, runs of empty steps joined into one
 * line, so nothing scrolls sideways. There's no drag, so touch scrolling is never taken
 * over by a card: a card's ⋯ or a long-press opens the Move sheet instead.
 */
export function CompactTrack({
  track,
  tasks,
  theme,
  gutter,
  showProject,
  revealAll = false,
  openId = null,
  onOpen,
  onMove,
  doneOpen = false,
  onToggleDone,
  unloadedDone = 0,
}: {
  track: Track;
  tasks: CardView[];
  theme: PluginTheme;
  /** Done shows all its rows ("Show N more" pressed). Held by the board, which fetches the rest of Done for it. */
  doneOpen?: boolean;
  onToggleDone?: () => void;
  /** Done tasks the board counts but hasn't fetched: in the counts and Done's "Show N more". */
  unloadedDone?: number;
  /** The page's horizontal margin. */
  gutter: number;
  showProject: boolean;
  /** A search is active: show every card, whatever is folded (decision 42). */
  revealAll?: boolean;
  /** The task open beside the board, or under it on compact. */
  openId?: string | null;
  onOpen: (id: string) => void;
  /** Opens the Move sheet for a task. */
  onMove: (id: string) => void;
}) {
  const { colors } = theme;
  const mine = tasks.filter((t) => t.trackId === track.id);
  const working = mine.filter((t) => t.ball.state === "working").length;
  return (
    <View style={{ paddingHorizontal: gutter, gap: SPACE.md }}>
      <View style={{ gap: SPACE.xs }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: SPACE.sm, rowGap: SPACE.xs }}>
          <Text style={{ color: colors.foreground, fontSize: TYPE.title, fontWeight: WEIGHT.semibold, flexShrink: 1 }}>{track.name}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.body }}>{mine.filter((t) => !t.archivedAt).length + unloadedDone}</Text>
          {working > 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
              <StatusMark theme={theme} tone="working" size={12} />
              <Text style={{ color: ballColor("working", theme), fontSize: TYPE.meta }}>{`${working} working`}</Text>
            </View>
          ) : null}
        </View>
        {track.description ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }} numberOfLines={1}>
            {track.description}
          </Text>
        ) : null}
      </View>
      <View style={{ borderRadius: 12, backgroundColor: colors.surface1, overflow: "hidden" }}>
        {segments(boardSteps(track, mine), mine).map((segment, i) =>
          segment.kind === "empty" ? (
            // A run of empty steps is one muted line, so the whole pipeline stays visible in little space.
            <View key={segment.steps[0]!.id} style={[{ minHeight: 34, justifyContent: "center", paddingHorizontal: SPACE.md }, i === 0 ? null : { borderTopWidth: 1, borderTopColor: colors.border }]}>
              <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, paddingLeft: SPACE.lg }} numberOfLines={2}>
                {[...segment.steps.map((c) => c.name), "empty"].join(" · ")}
              </Text>
            </View>
          ) : (
            <StepSection
              key={segment.step.id}
              track={track}
              step={segment.step}
              cards={mine.filter((t) => t.stepId === segment.step.id)}
              first={i === 0}
              theme={theme}
              showProject={showProject}
              revealAll={revealAll}
              openId={openId}
              onOpen={onOpen}
              onMove={onMove}
              doneOpen={doneOpen}
              onToggleDone={onToggleDone}
              unloaded={segment.step.id === DONE.id ? unloadedDone : 0}
            />
          ),
        )}
      </View>
    </View>
  );
}

type Segment = { kind: "step"; step: Step } | { kind: "empty"; steps: Step[] };

/** The track's steps in order, with each run of consecutive empty steps joined into one. */
function segments(steps: readonly Step[], cards: readonly CardView[]): Segment[] {
  const out: Segment[] = [];
  for (const step of steps) {
    const last = out.at(-1);
    if (cards.some((t) => t.stepId === step.id)) out.push({ kind: "step", step });
    else if (last?.kind === "empty") last.steps.push(step);
    else out.push({ kind: "empty", steps: [step] });
  }
  return out;
}

function StepSection({
  track,
  step,
  cards,
  first,
  theme,
  showProject,
  revealAll,
  openId,
  onOpen,
  onMove,
  doneOpen,
  onToggleDone,
  unloaded,
}: {
  track: Track;
  step: Step;
  cards: CardView[];
  first: boolean;
  theme: PluginTheme;
  showProject: boolean;
  revealAll: boolean;
  openId: string | null;
  onOpen: (id: string) => void;
  onMove: (id: string) => void;
  doneOpen: boolean;
  onToggleDone: (() => void) | undefined;
  unloaded: number;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const folds = useFolds();
  const gate = gateLabel(step);
  // A search shows its matches without touching your folds, so clearing it puts the board back as it was.
  const folded = !revealAll && folds.isFolded(track.id, step.id, cards.length);
  const rowHeight = compact ? TOUCH_TARGET : 36;
  const { visible, extra } = foldDone(step.id, cards, doneOpen || revealAll, unloaded);
  const border = first ? null : { borderTopWidth: 1, borderTopColor: colors.border };
  // Shown archived tasks aren't counted (decision 64).
  const count = cards.filter((t) => !t.archivedAt).length + unloaded;

  const header = (
    <>
      <Icon name={folded ? "ChevronRight" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
      <Text style={{ color: isUnknownStep(step) ? colors.foregroundMuted : colors.foreground, fontWeight: WEIGHT.semibold, fontSize: compact ? TYPE.body : TYPE.row, flexShrink: 1, fontStyle: isUnknownStep(step) ? "italic" : "normal" }} numberOfLines={1}>
        {step.name}
      </Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.row }}>{count || ""}</Text>
      <View style={{ flex: 1 }} />
      {gate ? (
        <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 999, paddingHorizontal: SPACE.sm, paddingVertical: 1 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>{gate}</Text>
        </View>
      ) : null}
    </>
  );
  const headerStyle = { flexDirection: "row" as const, alignItems: "center" as const, gap: SPACE.sm, paddingHorizontal: SPACE.md };

  return (
    <View style={border}>
      {revealAll ? (
        // Not a toggle during a search: folding here would change the folds the search promised to leave alone.
        <View style={[headerStyle, { minHeight: rowHeight }]}>{header}</View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${step.name}, ${count} ${count === 1 ? "task" : "tasks"}`}
          aria-expanded={!folded}
          onPress={() => folds.toggle(track.id, step.id, cards.length)}
          style={({ pressed }) => [headerStyle, { minHeight: rowHeight, opacity: pressed ? 0.7 : 1 }]}
        >
          {header}
        </Pressable>
      )}
      {folded ? null : (
        <View style={{ paddingBottom: SPACE.xs }}>
          {visible.map((t) => (
            <TaskRow key={t.id} task={t} theme={theme} showProject={showProject} open={t.id === openId} onPress={() => onOpen(t.id)} onMove={() => onMove(t.id)} />
          ))}
          {extra > 0 && !revealAll ? (
            <View style={{ paddingHorizontal: SPACE.xxxl, paddingVertical: SPACE.sm, flexDirection: "row" }}>
              <FoldToggle theme={theme} extra={extra} expanded={doneOpen} onToggle={() => onToggleDone?.()} />
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

/** Hold before a press counts as a long-press; short, so it wins over the browser's text selection on the web build. */
const LONG_PRESS_MS = 400;

/** One card as one row: status dot, the title on up to two lines, then the task key, the reason and how long ago. */
function TaskRow({
  task,
  theme,
  showProject,
  open,
  onPress,
  onMove,
}: {
  task: CardView;
  theme: PluginTheme;
  showProject: boolean;
  /** The task is open, so its row is highlighted. */
  open: boolean;
  onPress: () => void;
  onMove: () => void;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const target = compact ? TOUCH_TARGET : 36;
  const since = timeAgo(task.ball.since);
  const done = task.ball.state === "done";
  const meta = [task.key, task.archivedAt ? "Archived" : null, task.ball.reason, task.suggestedCount > 0 ? `${task.suggestedCount} suggested` : null].filter(Boolean).join(" · ");
  // The row and its ⋯ are siblings, not nested: react-native-web renders both as <button>, and a button
  // inside a button is invalid HTML that screen readers flatten.
  return (
    <View style={{ flexDirection: "row", alignItems: "stretch", minHeight: target, opacity: task.archivedAt ? ARCHIVED_OPACITY : 1, backgroundColor: open ? colors.surface2 : "transparent" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${task.title}, ${task.ball.reason}`}
        onPress={onPress}
        // An archived task can't move until it's unarchived, so it offers no Move.
        onLongPress={task.archivedAt ? undefined : onMove}
        delayLongPress={LONG_PRESS_MS}
        style={({ pressed }) => ({
          flex: 1,
          flexDirection: "row",
          alignItems: "flex-start",
          gap: SPACE.md,
          paddingLeft: SPACE.lg,
          paddingVertical: SPACE.sm,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <View style={{ height: compact ? 20 : 18, justifyContent: "center" }}>
          {task.wrapup?.state === "failed" ? <Icon name="TriangleAlert" size={12} color={colors.statusWarning} /> : <StatusMark theme={theme} tone={ballTone(task.ball.state)} size={12} />}
        </View>
        <View style={{ flex: 1, gap: SPACE.xs }}>
          <Text selectable={false} style={{ color: done ? colors.foregroundMuted : colors.foreground, fontSize: compact ? TYPE.body : TYPE.row, lineHeight: compact ? 20 : 18, fontWeight: WEIGHT.medium }} numberOfLines={2}>
            {task.title}
          </Text>
          {/* The time has its own text, so a long reason truncates before it does. */}
          <View style={{ flexDirection: "row", gap: SPACE.xs }}>
            <Text selectable={false} style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, flexShrink: 1 }} numberOfLines={1}>
              {meta}
            </Text>
            {since ? (
              <Text selectable={false} style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, flexShrink: 0 }} numberOfLines={1}>
                {`· ${since}`}
              </Text>
            ) : null}
            {showProject ? (
              <Text selectable={false} style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, flexShrink: 1 }} numberOfLines={1}>
                {`· ${task.projectName}`}
              </Text>
            ) : null}
          </View>
        </View>
      </Pressable>
      {task.archivedAt ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Move ${task.title}`}
          onPress={onMove}
          // As tall as the row, so the target stays 44pt on a phone without making the row taller.
          style={({ pressed }) => ({ width: target, alignSelf: "stretch", minHeight: target, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.5 : 1 })}
        >
          <Icon name="Ellipsis" size={18} color={theme.colors.foregroundMuted} />
        </Pressable>
      )}
    </View>
  );
}
