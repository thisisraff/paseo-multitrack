import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useContext, useEffect, useRef, useState } from "react";
import { PanResponder, Pressable, ScrollView, Text, View, type GestureResponderEvent, type PanResponderGestureState } from "react-native";
import { taskMoveRpc, type CardView } from "../shared/rpc.ts";
import { boardSteps, isUnknownStep } from "../shared/board-steps.ts";
import { BACKLOG, DONE, isAgentStep, isMergeStep, isScriptStep, type Step, type Track } from "../shared/tracks.ts";
import { movedMessage, ownMove, useAcknowledge } from "./acknowledge.ts";
import { BoardPage, boardView, useBoardView, useScrollRestore } from "./board-state.ts";
import { stepAt, inFrame, useDropZones, useHoveredStep, type DropTarget, type Frame } from "./drop-zones.ts";
import { queryKeys, useRefreshAll } from "./hooks.ts";
import { TaskCard } from "./TaskCard.tsx";
import { useTracks } from "./tracks.ts";
import { ErrorText, IconButton, SPACE, TYPE, WEIGHT } from "./ui.tsx";

/** Every step is full and the same width, so steps line up across lanes; a lane that doesn't fit scrolls (decision 3). */
const STEP_WIDTH = 240;
/** Done keeps growing; show the newest few and fold the rest. */
export const DONE_VISIBLE = 3;
/** Pointer travel before a press turns into a drag, so taps and buttons on cards keep working. */
const DRAG_THRESHOLD = 6;

/** Who lets a task out of the step, when it isn't automatic: "Approval" or "You". */
export function gateLabel(step: Step): string | null {
  return step.exit === "approve" ? "Approval" : step.exit === "human" ? "You" : null;
}

export type StepKind = "backlog" | "agent" | "script" | "merge" | "human" | "done";

/** What kind of step it is, which its header shows as an icon. */
export function stepKind(step: Step): StepKind {
  return step.id === BACKLOG.id ? "backlog" : step.id === DONE.id ? "done" : isAgentStep(step) ? "agent" : isScriptStep(step) ? "script" : isMergeStep(step) ? "merge" : "human";
}

const KIND_ICON: Record<StepKind, string> = { backlog: "CircleDashed", agent: "Bot", script: "SquareTerminal", merge: "GitMerge", human: "User", done: "CircleCheck" };
const KIND_LABEL: Record<StepKind, string> = { backlog: "backlog", agent: "agent step", script: "script step", merge: "merge step", human: "human step", done: "done" };

/** Newest first, as Done shows its cards. */
export function newestFirst(tasks: readonly CardView[]): CardView[] {
  return [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * The cards a step shows, how many Done folds away, and how many it can fold (`extra`). Done is
 * always newest first, and only it folds, past its newest few. `unloaded` counts Done tasks the board
 * hasn't fetched yet: they fold away too, until "Show N more" fetches them.
 */
export function foldDone(stepId: string, cards: CardView[], showAll: boolean, unloaded = 0): { visible: CardView[]; hidden: number; extra: number } {
  if (stepId !== DONE.id) return { visible: cards, hidden: 0, extra: 0 };
  const extra = Math.max(0, cards.length + unloaded - DONE_VISIBLE);
  const sorted = newestFirst(cards);
  return showAll ? { visible: sorted, hidden: 0, extra } : { visible: sorted.slice(0, DONE_VISIBLE), hidden: extra, extra };
}

/** Done's fold, the same on desktop and compact: "Show N more", then "Show fewer". */
export function FoldToggle({ theme, extra, expanded, onToggle }: { theme: PluginTheme; extra: number; expanded: boolean; onToggle: () => void }) {
  const label = expanded ? "Show fewer" : `Show ${extra} more`;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} aria-expanded={expanded} onPress={onToggle} hitSlop={6} style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1, paddingVertical: SPACE.xs })}>
      <Text style={{ color: theme.colors.accent, fontSize: TYPE.row, fontWeight: WEIGHT.medium }}>{label}</Text>
    </Pressable>
  );
}

/**
 * Where to scroll a lane so a step is in view: nowhere (null) when it already is, whole;
 * otherwise centred, as far as the lane's start allows.
 */
export function laneRevealOffset(step: { x: number; width: number }, offset: number, viewport: number): number | null {
  if (step.x >= offset && step.x + step.width <= offset + viewport) return null;
  return Math.max(0, Math.round(step.x + step.width / 2 - viewport / 2));
}

/** `runAutomation` is false to move without starting the step's agent (the task menu's choice); a drop always starts it. */
type MoveInput = { task: CardView; trackId: string; stepId: string; runAutomation?: boolean };

/** Every search's cache: `queryKeys.search(query)` without the query. */
const SEARCHES = queryKeys.search("").slice(0, -1);

/**
 * A card dropped on another step: the board shows it there at once and puts it back if the move
 * fails, as `task.move` takes a few seconds to stop hooks and start the next agent.
 */
export function useDropMove() {
  const move = useRpc(taskMoveRpc);
  const refresh = useRefreshAll();
  const client = useQueryClient();
  const tracks = useTracks();
  const acknowledge = useAcknowledge();
  // Every cache under the board's key holds `{ tasks }`, so a card from a Done or archived fetch moves too;
  // a settled card only a search found is in that search's `cards`. Its `ids` are copied because
  // `useTaskSearch` shows a new answer only when they change.
  const place = (id: string, at: { trackId: string; stepId: string }) => {
    const moved = (t: CardView) => (t.id === id ? { ...t, ...at } : t);
    client.setQueriesData<{ tasks: CardView[] }>({ queryKey: queryKeys.board() }, (b) => b && { ...b, tasks: b.tasks.map(moved) });
    client.setQueriesData<{ ids: ReadonlySet<string>; cards: readonly CardView[] }>({ queryKey: SEARCHES }, (s) => s && { ids: new Set(s.ids), cards: s.cards.map(moved) });
  };
  return useMutation({
    // The board doesn't poll while this runs (`useBoard`): a poll would put the card back where it was.
    mutationKey: queryKeys.drop(),
    mutationFn: ({ task, trackId, stepId, runAutomation = true }: MoveInput) =>
      move({ id: task.id, stepId, ...(trackId !== task.trackId ? { trackId } : {}), stopRunning: true, runAutomation, doneActions: true }),
    onMutate: async ({ task, trackId, stepId }: MoveInput) => {
      ownMove(task.id).onMutate();
      // A refetch already on its way would put the card back where it was.
      await Promise.all([client.cancelQueries({ queryKey: queryKeys.board() }), client.cancelQueries({ queryKey: SEARCHES })]);
      place(task.id, { trackId, stepId });
    },
    onError: (_error, { task }) => place(task.id, { trackId: task.trackId, stepId: task.stepId }),
    onSuccess: (_result, { trackId, stepId, runAutomation = true }) => acknowledge(movedMessage(tracks.find(trackId), stepId, { runAutomation, doneActions: true })),
    onSettled: (_result, _error, { task }) => {
      ownMove(task.id).onSettled();
      refresh();
    },
  });
}

interface Drag {
  task: CardView;
  /** Pointer position relative to the board. */
  x: number;
  y: number;
  /** Where on the card it was grabbed. */
  grabX: number;
  grabY: number;
  width: number;
}

/**
 * A track's steps. Cards can be dragged between steps, or onto another track's lane (decision 45);
 * dropping moves the task (and runs that step's automation).
 */
export function TrackBoard({
  track,
  tasks,
  theme,
  onOpen,
  onCreate,
  onDragChange,
  onMenu,
  flashing,
  showProject = true,
  revealAll = false,
  doneOpen = false,
  onToggleDone,
  unloadedDone = 0,
}: {
  track: Track;
  tasks: CardView[];
  theme: PluginTheme;
  /** Done shows all its cards ("Show N more" pressed). Held by the board, which fetches the rest of Done for it. */
  doneOpen?: boolean;
  onToggleDone?: () => void;
  /** Done tasks the board counts but hasn't fetched: in Done's count and its "Show N more". */
  unloadedDone?: number;
  /** Stable, as the cards are memoized. */
  onOpen: (id: string) => void;
  /** Adds a task to the track; shown at the foot of Backlog, where the new task lands. */
  onCreate?: () => void;
  /** Lets the page stop scrolling while a card is being dragged. */
  onDragChange?: (dragging: boolean) => void;
  /** Opens a card's Move sheet. Stable, as the cards are memoized. */
  onMenu?: (id: string) => void;
  /** Tasks an agent's outcome just moved, outlined for a moment. */
  flashing?: ReadonlySet<string>;
  showProject?: boolean;
  /** A search is active: Done shows every card (decision 42). */
  revealAll?: boolean;
}) {
  const mutation = useDropMove();
  // A card whose move is on its way doesn't drag again until it lands.
  const landing = new Set(
    useMutationState({ filters: { mutationKey: queryKeys.drop(), status: "pending" }, select: (m) => (m.state.variables as MoveInput | undefined)?.task.id }),
  );
  const openId = useBoardView().task;

  const boardRef = useRef<View>(null);
  const board = useRef<Frame>({ x: 0, y: 0, width: 0, height: 0 });
  const stepX = useRef<Record<string, { x: number; width: number }>>({});
  const scrollX = useRef(0);
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const zones = useDropZones();
  const tracks = useTracks();
  const hovered = useHoveredStep(zones, track.id);
  const setDrag = (next: Drag | null) => {
    if ((dragRef.current === null) !== (next === null)) onDragChange?.(next !== null);
    dragRef.current = next;
    setDragState(next);
  };
  const mine = tasks.filter((t) => t.trackId === track.id);
  const steps = boardSteps(track, mine);

  // Frames outlive their steps, so only a step the board still shows as known can be a target.
  const known = useRef(new Set<string>());
  known.current = new Set(steps.filter((c) => !isUnknownStep(c)).map((c) => c.id));
  const trackId = track.id;
  useEffect(
    () =>
      zones.add({
        measure: () =>
          boardRef.current?.measureInWindow((x, y, width, height) => {
            board.current = { x, y, width, height };
          }),
        at: (x, y) => {
          if (!inFrame(board.current, x, y)) return null;
          const frames = Object.fromEntries(Object.entries(stepX.current).filter(([id]) => known.current.has(id)));
          const stepId = stepAt(frames, x - board.current.x + scrollX.current);
          return stepId ? { trackId, stepId } : null;
        },
      }),
    [zones, trackId],
  );
  /** The target under the pointer, if dropping there would move the task. */
  const targetAt = (task: CardView, gesture: PanResponderGestureState): DropTarget | null => {
    const target = zones.at(gesture.moveX, gesture.moveY);
    if (!target || (target.trackId === task.trackId && target.stepId === task.stepId)) return null;
    // A merging track's tasks come only from PRs it adopts: the server refuses a move onto one.
    return target.trackId !== task.trackId && tracks.find(target.trackId)?.merges ? null : target;
  };

  const live = {
    start(task: CardView, card: Frame, gesture: PanResponderGestureState) {
      // Every zone re-measures, this lane included; the page doesn't scroll while a card is dragged.
      zones.measure();
      boardRef.current?.measureInWindow((x, y, width, height) => {
        board.current = { x, y, width, height };
        setDrag({ task, x: gesture.moveX - x, y: gesture.moveY - y, grabX: gesture.x0 - card.x, grabY: gesture.y0 - card.y, width: card.width });
        zones.hover(targetAt(task, gesture));
      });
    },
    move(gesture: PanResponderGestureState) {
      const d = dragRef.current;
      if (!d) return;
      setDrag({ ...d, x: gesture.moveX - board.current.x, y: gesture.moveY - board.current.y });
      zones.hover(targetAt(d.task, gesture));
    },
    end(gesture: PanResponderGestureState) {
      const d = dragRef.current;
      setDrag(null);
      zones.hover(null);
      if (!d) return;
      const target = targetAt(d.task, gesture);
      if (!target) return;
      mutation.mutate({ task: d.task, ...target });
    },
    cancel() {
      setDrag(null);
      zones.hover(null);
    },
  };
  // The cards are memoized, so they get one handlers object for good, which calls the latest of these.
  const latest = useRef(live);
  latest.current = live;
  const [handlers] = useState<DragHandlers>(() => ({
    start: (...args) => latest.current.start(...args),
    move: (g) => latest.current.move(g),
    end: (g) => latest.current.end(g),
    cancel: () => latest.current.cancel(),
  }));

  // A new Tasks page scrolls the lane back to where the page you left had it, once its steps are
  // laid out. Only the page showing stores where it is, so a page underneath can't overwrite it.
  const page = useContext(BoardPage);
  const viewport = useRef(0);
  // The open task's step, if it's in this lane and laid out.
  const openFrame = () => {
    const open = mine.find((t) => t.id === openId);
    return open ? stepX.current[open.stepId] : undefined;
  };
  // Coming back, the open card is brought into view rather than the old offset kept, as it may have moved meanwhile.
  const scroll = useScrollRestore(
    true,
    () => {
      const stored = boardView.scroll.x.get(trackId) ?? 0;
      const frame = openFrame();
      return (frame && viewport.current > 0 ? laneRevealOffset(frame, stored, viewport.current) : null) ?? stored;
    },
    page !== null,
  );
  const reveal = () => {
    const frame = openFrame();
    const to = frame && viewport.current > 0 ? laneRevealOffset(frame, scrollX.current, viewport.current) : null;
    if (to !== null) scroll.ref.current?.scrollTo({ x: to, animated: true });
  };
  const openStep = mine.find((t) => t.id === openId)?.stepId;
  useEffect(reveal, [openId, openStep]);

  return (
    <View ref={boardRef}>
      <ErrorText theme={theme} error={mutation.error} />
      <ScrollView
        ref={scroll.ref}
        horizontal
        scrollEnabled={drag === null}
        onScroll={(e) => {
          scrollX.current = e.nativeEvent.contentOffset.x;
          if (scroll.scrolled(scrollX.current) && boardView.showing(page) && e.nativeEvent.layoutMeasurement.width > 0) boardView.scroll.x.set(trackId, scrollX.current);
        }}
        onLayout={(e) => {
          const was = viewport.current;
          viewport.current = e.nativeEvent.layout.width;
          scroll.onLayout(e);
          // The pane opening beside the board narrows the lane. The first layout is the restore's.
          if (was > 0 && was !== viewport.current) reveal();
        }}
        onContentSizeChange={scroll.onContentSizeChange}
        scrollEventThrottle={32}
        contentContainerStyle={{ paddingHorizontal: SPACE.xxl, paddingVertical: SPACE.xs, gap: SPACE.sm }}
      >
        {steps.map((step) => {
          const cards = mine.filter((t) => t.stepId === step.id);
          const unloaded = step.id === DONE.id ? unloadedDone : 0;
          const { visible, extra } = foldDone(step.id, cards, doneOpen || revealAll, unloaded);
          const kind = stepKind(step);
          const isTarget = hovered === step.id;
          const unknown = isUnknownStep(step);
          return (
            <View
              key={step.id}
              testID={`lane-step-${step.id}`}
              onLayout={(e) => {
                // Nothing can be moved into a step the track doesn't have, so it isn't a drop target.
                if (unknown) {
                  delete stepX.current[step.id];
                  return;
                }
                const { x, width } = e.nativeEvent.layout;
                stepX.current[step.id] = { x, width };
              }}
              style={{
                width: STEP_WIDTH,
                minHeight: 120,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: isTarget ? theme.colors.accent : "transparent",
                backgroundColor: theme.colors.surface1,
                opacity: unknown ? 0.7 : 1,
              }}
            >
              <View style={{ flexGrow: 1, gap: SPACE.sm, padding: SPACE.sm }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, paddingHorizontal: SPACE.xs, height: 24 }}>
                  <View accessibilityLabel={KIND_LABEL[kind]}>
                    <Icon name={KIND_ICON[kind]} size={14} color={theme.colors.foregroundMuted} />
                  </View>
                  <Text style={{ color: unknown ? theme.colors.foregroundMuted : theme.colors.foreground, fontWeight: WEIGHT.semibold, fontSize: TYPE.row, flexShrink: 1, fontStyle: unknown ? "italic" : "normal" }} numberOfLines={1}>
                    {step.name}
                  </Text>
                  {/* An empty step shows no count, here and on compact. */}
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{cards.filter((t) => !t.archivedAt).length + unloaded || ""}</Text>
                  <View style={{ flex: 1 }} />
                  {onCreate && step.id === BACKLOG.id ? <IconButton theme={theme} icon="Plus" hint={`New ${track.name} task`} onPress={onCreate} bare size={{ width: 24, height: 24 }} /> : null}
                </View>
                <View style={{ gap: SPACE.sm }}>
                  {visible.map((t) => (
                    <DraggableCard
                      key={t.id}
                      task={t}
                      theme={theme}
                      dragging={drag?.task.id === t.id}
                      landing={landing.has(t.id)}
                      open={openId === t.id}
                      flash={!!flashing?.has(t.id)}
                      onOpen={onOpen}
                      onMenu={onMenu}
                      handlers={handlers}
                      showProject={showProject}
                    />
                  ))}
                  {visible.length === 0 ? (
                    <View
                      style={{
                        borderRadius: 6,
                        borderWidth: 1,
                        borderStyle: "dashed",
                        borderColor: isTarget ? theme.colors.accent : theme.colors.border,
                        paddingVertical: SPACE.md,
                        paddingHorizontal: SPACE.sm,
                        alignItems: "center",
                      }}
                    >
                      <Text style={{ color: isTarget ? theme.colors.accent : theme.colors.foregroundMuted, fontSize: TYPE.meta, textAlign: "center" }}>
                        {isTarget ? (isAgentStep(step) ? `Drop to start ${step.name}` : isScriptStep(step) ? `Drop to run ${step.name}` : "Drop to move here") : "No tasks"}
                      </Text>
                    </View>
                  ) : null}
                  {extra > 0 && !revealAll ? (
                    <View style={{ paddingHorizontal: SPACE.xs }}>
                      <FoldToggle theme={theme} extra={extra} expanded={doneOpen} onToggle={() => onToggleDone?.()} />
                    </View>
                  ) : null}
                </View>
              </View>
            </View>
          );
        })}
      </ScrollView>
      {drag ? (
        // The card follows the pointer above the steps (inside them it would be clipped by their scroll views).
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: drag.x - drag.grabX,
            top: drag.y - drag.grabY,
            width: drag.width,
            opacity: 0.9,
            transform: [{ rotate: "2deg" }],
          }}
        >
          <TaskCard task={drag.task} theme={theme} showProject={showProject} onPress={() => {}} />
        </View>
      ) : null}
    </View>
  );
}

type DragHandlers = {
  start(task: CardView, card: Frame, gesture: PanResponderGestureState): void;
  move(gesture: PanResponderGestureState): void;
  end(gesture: PanResponderGestureState): void;
  cancel(): void;
};

const DraggableCard = memo(function DraggableCard({
  task,
  theme,
  dragging,
  landing,
  open,
  flash,
  onOpen,
  onMenu,
  handlers,
  showProject,
}: {
  task: CardView;
  theme: PluginTheme;
  dragging: boolean;
  /** Its move is on its way. */
  landing: boolean;
  open: boolean;
  flash: boolean;
  showProject: boolean;
  onOpen: (id: string) => void;
  onMenu?: (id: string) => void;
  handlers: DragHandlers;
}) {
  const onPress = useCallback(() => onOpen(task.id), [onOpen, task.id]);
  const menu = useCallback(() => onMenu?.(task.id), [onMenu, task.id]);
  const cardRef = useRef<View>(null);
  // The responder is created once; it reads the latest props through this ref.
  const latest = useRef({ task, handlers });
  latest.current = { task, handlers };

  const responder = useRef(
    PanResponder.create({
      // Claim the gesture from the card's buttons only once the pointer has really moved.
      onMoveShouldSetPanResponderCapture: (_e: GestureResponderEvent, g) => Math.abs(g.dx) + Math.abs(g.dy) > DRAG_THRESHOLD,
      onPanResponderGrant: (_e, g) => {
        cardRef.current?.measureInWindow((x, y, width, height) => latest.current.handlers.start(latest.current.task, { x, y, width, height }, g));
      },
      onPanResponderMove: (_e, g) => latest.current.handlers.move(g),
      onPanResponderRelease: (_e, g) => latest.current.handlers.end(g),
      onPanResponderTerminate: () => latest.current.handlers.cancel(),
      onPanResponderTerminationRequest: () => false,
    }),
  ).current;

  return (
    // An archived task can't move until it's unarchived, so it doesn't drag, and offers no Move sheet.
    <View ref={cardRef} {...(task.archivedAt || landing ? {} : responder.panHandlers)} style={{ opacity: dragging ? 0.35 : 1 }}>
      <TaskCard task={task} theme={theme} showProject={showProject} open={open} flash={flash} onPress={onPress} onMenu={onMenu && !task.archivedAt ? menu : undefined} />
    </View>
  );
});
