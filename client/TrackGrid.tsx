import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Rect } from "./popover.tsx";
import type { CardView } from "../shared/rpc.ts";
import { timeAgo } from "../shared/time.ts";
import { boardSteps, isUnknownStep, type BoardStep } from "../shared/board-steps.ts";
import { BACKLOG, DONE, type Track } from "../shared/tracks.ts";
import { ARCHIVED_OPACITY, ballTone } from "./style.ts";
import { FoldToggle, foldDone } from "./TrackBoard.tsx";
import { Compact, SPACE, StatusMark, TOUCH_TARGET, TYPE, WEIGHT } from "./ui.tsx";
import { useRemembered, useWidth } from "./remembered.ts";
import { sizeOf } from "./web.ts";

const TITLE_MIN = 260;
/** The most of a table the titles take: the pipeline keeps the rest. */
const TITLE_SHARE = 0.45;
/** A row's status mark and the gap after it, before the title's text. */
const MARK_AND_GAP = 12 + SPACE.md;
const CELL_MAX = 160;
const CELL_MIN = 22;
/** Narrower than this, step names don't fit over the cells and move into each row's meta line. */
const LABEL_MIN = 56;
const MENU_WIDTH = 36;
/** Half the current step's mark plus a little air: the pipeline's line stops this far from its centre. */
const MARK_CLEARANCE = 10;

/**
 * A track as a table (decision 68): one row per task, one narrow cell per step, so where a task
 * stands in its pipeline reads like a progress bar and the whole track fits the board's width.
 * Cells shrink with the board; on a phone a row is its title and meta line, which names the step. There's no drag: a row's ⋯ or
 * a long-press opens the Move sheet.
 */
export function TrackGrid({
  track,
  tasks,
  theme,
  gutter,
  showProject,
  revealAll,
  openId,
  menuId,
  shared,
  onMeasure,
  onMenu,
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
  /** Done tasks the board counts but hasn't fetched: in "Show N more". */
  unloadedDone?: number;
  gutter: number;
  showProject: boolean;
  /** A search is active: show every Done task (decision 42). */
  revealAll: boolean;
  openId: string | null;
  /** The task whose menu is open, if one is. */
  menuId?: string | null;
  /**
   * Sizes shared by every grid on the page, so Backlog and Done line up from track to track: the
   * widest title any grid measured and the most steps any track has. Without them a grid sizes itself.
   */
  shared?: { natural: number; steps: number };
  /** Reports this grid's widest title or meta line, for `shared`. */
  onMeasure?: (trackId: string, natural: number) => void;
  /** A desktop board's task menu, opened by a row's ⋯ at its place on screen; without it the ⋯ opens the Move sheet. */
  onMenu?: (id: string, anchor: Rect) => void;
  onOpen: (id: string) => void;
  onMove: (id: string) => void;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const { width, ref: table, onLayout } = useWidth(`grid.width:${track.id}`);
  const mine = tasks.filter((t) => t.trackId === track.id);
  // Keyed on the steps the tasks sit in rather than the tasks, so a task's change keeps the array and the memoized rows skip re-rendering.
  const sitting = [...new Set(mine.map((t) => t.stepId))].join("\n");
  const steps = useMemo(() => boardSteps(track, mine), [track, sitting]);
  const menu = compact ? TOUCH_TARGET : MENU_WIDTH;
  // How wide the longest title or meta line is on one line, measured off screen (see below).
  const [own, setOwn] = useRemembered(`grid.own:${track.id}`, 0);
  const titles = useRef<View>(null);
  // The width last reported, so a render that doesn't change it doesn't call `onMeasure` again.
  const reported = useRef(0);
  const takeTitles = (laidOut: number) => {
    if (laidOut <= 0) return;
    const measured = Math.ceil(laidOut);
    setOwn(measured);
    if (measured === reported.current) return;
    reported.current = measured;
    onMeasure?.(track.id, measured);
  };
  // Also before paint, after every render (titles change with the tasks), so the first load's steps don't shift a frame later.
  useLayoutEffect(() => takeTitles(sizeOf(titles.current)?.width ?? 0));
  const natural = shared ? Math.max(shared.natural, own) : own;
  const span = shared ? Math.max(shared.steps, steps.length) : steps.length;
  const sized = gridSizes(width, span, menu, natural && natural + MARK_AND_GAP);
  const { title } = sized;
  // Where the cells can't sit beside the titles (a phone), a row is its title and meta line alone,
  // and the meta line names the step: a pipeline squeezed under the title says less than its name.
  // Only once the table has a size, so a grid not laid out yet (and the tests' DOM) still draws it.
  const wraps = width > 0 && sized.wraps;
  // Every pipeline is as wide as the longest one, and its first and last steps' centres sit where
  // the longest one's do, so Backlog and Done line up from track to track; a track with fewer steps
  // spreads the ones between further apart. Its cells then reach `offset` past the pipeline's ends
  // (a negative margin), where the line doesn't run and only a step name can overhang.
  const cell = steps.length > 1 ? (sized.cell * (span - 1)) / (steps.length - 1) : sized.cell;
  const offset = (sized.cell - cell) / 2;
  const labels = cell >= LABEL_MIN;

  const step = (t: CardView) => steps.findIndex((c) => c.id === t.stepId);
  const since = (t: CardView) => t.ball.since ?? t.updatedAt;
  // Closest to shipping on top: those are the next to need you. Backlog and Done, the least live, go last.
  const inFlight = mine
    .filter((t) => t.stepId !== BACKLOG.id && t.stepId !== DONE.id)
    .sort((a, b) => step(b) - step(a) || since(b).localeCompare(since(a)));
  const backlog = mine.filter((t) => t.stepId === BACKLOG.id).sort((a, b) => since(b).localeCompare(since(a)));
  const done = foldDone(DONE.id, mine.filter((t) => t.stepId === DONE.id), doneOpen || revealAll, unloadedDone);
  const rows = [...inFlight, ...backlog, ...done.visible];

  return (
    <View style={{ paddingHorizontal: gutter }}>
      <View ref={table} style={{ borderRadius: 12, backgroundColor: colors.surface1, overflow: "hidden" }} onLayout={onLayout}>
        {labels ? (
          <View style={{ flexDirection: "row", alignItems: "flex-end", paddingLeft: SPACE.lg, paddingVertical: SPACE.sm, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <View style={{ width: title + SPACE.lg }} />
            <View style={{ flexDirection: "row", marginHorizontal: offset }}>
              {steps.map((c) => (
                <Text key={c.id} style={{ width: cell, color: colors.foregroundMuted, fontSize: TYPE.small, textAlign: "center", fontStyle: isUnknownStep(c) ? "italic" : "normal" }} numberOfLines={2}>
                  {c.name}
                </Text>
              ))}
            </View>
          </View>
        ) : null}
        <View style={{ paddingVertical: SPACE.xs }}>
          {rows.map((t) => (
            <GridRow key={t.id} task={t} steps={steps} at={step(t)} cell={cell} offset={offset} labels={labels} title={title} wraps={wraps} menu={menu} theme={theme} showProject={showProject} open={t.id === openId} menuOpen={t.id === menuId} onMenu={onMenu} onOpen={onOpen} onMove={onMove} />
          ))}
          {done.extra > 0 && !revealAll ? (
            <View style={{ paddingHorizontal: SPACE.lg, paddingVertical: SPACE.sm, flexDirection: "row" }}>
              <FoldToggle theme={theme} extra={done.extra} expanded={doneOpen} onToggle={() => onToggleDone?.()} />
            </View>
          ) : null}
        </View>
        {/* The titles' column is as wide as its longest line, so the pipeline starts right after the
            titles instead of past a gap. Each title and meta line is laid out once more on one line,
            invisibly; this box takes the widest one's width. Only once the table has a size, so
            there's never a second copy of a row's text without a layout to measure. */}
        {/* Not where rows wrap: there each title fills its line, so there's nothing to size. */}
        {width > 0 && !wraps ? (
          <View
            pointerEvents="none"
            aria-hidden
            importantForAccessibility="no-hide-descendants"
            style={{ position: "absolute", top: 0, left: 0, opacity: 0, alignItems: "flex-start" }}
            ref={titles}
            onLayout={(e) => takeTitles(e.nativeEvent.layout.width)}
          >
            {rows.map((t) => (
              <View key={t.id}>
                <Text numberOfLines={1} style={TITLE_TEXT}>
                  {t.title}
                </Text>
                <Text numberOfLines={1} style={META_TEXT}>
                  {rowMeta(t, labels ? null : (steps[step(t)]?.name ?? null), showProject)}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const TITLE_TEXT = { fontSize: TYPE.row, lineHeight: 18, fontWeight: WEIGHT.medium } as const;
const META_TEXT = { fontSize: TYPE.meta } as const;

/** A row's second line: the key, the step when the header doesn't name it, the reason, follow-ups, the time and the project. */
function rowMeta(task: CardView, step: string | null, showProject: boolean): string {
  return [
    task.key,
    task.archivedAt ? "Archived" : null,
    step,
    task.ball.reason,
    task.suggestedCount > 0 ? `${task.suggestedCount} suggested` : null,
    timeAgo(task.ball.since),
    showProject ? task.projectName : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * A table's title width and cell width, for a table `width` px wide with `steps` cells, a `menu`
 * px ⋯ column and titles that want `natural` px on one line (0 before they're measured). The
 * titles get what they want, between TITLE_MIN and TITLE_SHARE of the table; the cells share the
 * rest up to their cap, and what's left after that goes past the pipeline, not between it and the
 * titles. When the cells can't fit beside the titles at their minimum, they wrap under them.
 */
export function gridSizes(width: number, steps: number, menu: number, natural: number): { title: number; cell: number; labels: boolean; wraps: boolean } {
  const title = Math.max(TITLE_MIN, Math.min(natural || TITLE_MIN, Math.round(width * TITLE_SHARE)));
  // The row's left padding, the gap between the title and the cells, and 2 px against rounding.
  const room = (width - SPACE.lg * 2 - menu - title - 2) / steps;
  const cell = Math.max(CELL_MIN, Math.min(CELL_MAX, Math.floor(room)));
  return { title, cell, labels: cell >= LABEL_MIN, wraps: room < CELL_MIN };
}

/** Hold before a press counts as a long-press, as on the compact list. */
const LONG_PRESS_MS = 400;

const GridRow = memo(function GridRow({
  task,
  steps,
  at,
  cell,
  offset,
  labels,
  title,
  wraps,
  menu,
  theme,
  showProject,
  open,
  menuOpen,
  onMenu,
  onOpen,
  onMove,
}: {
  task: CardView;
  steps: BoardStep[];
  at: number;
  cell: number;
  /** Where the first cell starts, from the pipeline's start (see TrackGrid). */
  offset: number;
  labels: boolean;
  title: number;
  /** The cells don't fit beside the title, so the row has no pipeline and the title takes the whole line. */
  wraps: boolean;
  menu: number;
  theme: PluginTheme;
  showProject: boolean;
  open: boolean;
  menuOpen: boolean;
  onMenu?: (id: string, anchor: Rect) => void;
  onOpen: (id: string) => void;
  onMove: (id: string) => void;
}) {
  const { colors } = theme;
  const step = steps[at];
  const menuButton = useRef<View>(null);
  // Without the header's names, the row says which step it's in.
  const meta = rowMeta(task, labels ? null : (step?.name ?? null), showProject);
  const failed = task.wrapup?.state === "failed";
  // The row and its ⋯ are siblings, not nested: react-native-web renders both as <button>.
  return (
    <View style={{ flexDirection: "row", alignItems: "stretch", opacity: task.archivedAt ? ARCHIVED_OPACITY : 1, backgroundColor: open ? colors.surface2 : "transparent" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${task.title}, ${step?.name ?? task.stepId}, ${task.ball.reason}`}
        onPress={() => onOpen(task.id)}
        // An archived task can't move until it's unarchived.
        onLongPress={task.archivedAt ? undefined : () => onMove(task.id)}
        delayLongPress={LONG_PRESS_MS}
        style={({ pressed }) => ({
          // Beside the titles, the row ends with its pipeline so the ⋯ sits right after Done; on a
          // phone, where the cells wrap under the title, it takes the whole line.
          ...(wraps ? { flex: 1 } : { flexShrink: 1 }),
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          columnGap: SPACE.lg,
          rowGap: SPACE.xs,
          paddingLeft: SPACE.lg,
          paddingVertical: SPACE.sm,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        <View style={[{ flexDirection: "row", gap: SPACE.md, minWidth: 0 }, wraps ? { flexGrow: 1, flexBasis: title } : { width: title }]}>
          <View style={{ height: 18, justifyContent: "center" }}>
            <StatusMark theme={theme} tone={ballTone(task.ball.state)} size={12} />
          </View>
          <View style={{ flex: 1, gap: SPACE.xs }}>
            <Text selectable={false} style={[TITLE_TEXT, { color: task.ball.state === "done" ? colors.foregroundMuted : colors.foreground }]} numberOfLines={2}>
              {task.title}
            </Text>
            <Text selectable={false} style={[META_TEXT, { color: colors.foregroundMuted }]} numberOfLines={1}>
              {meta}
            </Text>
          </View>
        </View>
        {wraps ? null : (
        <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: offset }}>
          {steps.map((c, i) => (
            <View key={c.id} style={{ width: cell, height: 18, alignItems: "center", justifyContent: "center" }}>
              {/* The line runs from the first step's centre to the last's: walked up to the mark, still to come after it. */}
              {i > 0 ? <View style={{ position: "absolute", left: 0, right: cell / 2 + (i === at ? MARK_CLEARANCE : 0), height: 2, backgroundColor: i <= at ? colors.foregroundMuted : colors.border }} /> : null}
              {i < steps.length - 1 ? <View style={{ position: "absolute", left: cell / 2 + (i === at ? MARK_CLEARANCE : 0), right: 0, height: 2, backgroundColor: i < at ? colors.foregroundMuted : colors.border }} /> : null}
              {i === at ? (
                <View accessibilityLabel={`${c.name}, step ${i + 1} of ${steps.length}`}>
                  {failed ? (
                    <Icon name="TriangleAlert" size={14} color={colors.statusWarning} />
                  ) : (
                    <StatusMark theme={theme} tone={ballTone(task.ball.state)} size={14} />
                  )}
                </View>
              ) : null}
            </View>
          ))}
        </View>
        )}
      </Pressable>
      {task.archivedAt ? null : (
        <Pressable
          accessibilityRole="button"
          ref={menuButton}
          // On desktop it opens the whole task menu, not just Move.
          accessibilityLabel={onMenu ? `Actions for ${task.title}` : `Move ${task.title}`}
          // Only the desktop's task menu is a menu; on a phone the ⋯ opens the Move sheet.
          aria-haspopup={onMenu ? "menu" : undefined}
          aria-expanded={onMenu ? menuOpen : undefined}
          onPress={() =>
            onMenu ? menuButton.current?.measureInWindow((x, y, width, height) => onMenu(task.id, { x, y, width, height })) : onMove(task.id)
          }
          style={({ pressed }) => ({ width: menu, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.5 : 1 })}
        >
          <Icon name="Ellipsis" size={18} color={colors.foregroundMuted} />
        </Pressable>
      )}
      {/* The rest of the row, past the ⋯, still opens the task, as the whole row did. */}
      {wraps ? null : <Pressable focusable={false} importantForAccessibility="no" aria-hidden onPress={() => onOpen(task.id)} style={{ flex: 1 }} />}
    </View>
  );
});
