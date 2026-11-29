import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, PanResponder, Pressable, ScrollView, Text, TextInput, useWindowDimensions, View, type ViewStyle } from "react-native";
import { needsYouNow, type BallState } from "../shared/ball.ts";
import { taskParkRpc, taskUnparkRpc, type CardView } from "../shared/rpc.ts";
import { taskMatcher } from "../shared/task-search.ts";
import { boardSteps } from "../shared/board-steps.ts";
import { BACKLOG, DONE, defaultTrack, type Track } from "../shared/tracks.ts";
import { BoardPage, boardView, useBoardPage, useBoardView, useOnTop, useScrollRestore } from "./board-state.ts";
import { useStepFlashes } from "./acknowledge.ts";
import { useBoardCards } from "./board-cards.ts";
import { CompactTrack } from "./CompactTrack.tsx";
import { MoveSheet } from "./MoveSheet.tsx";
import { DropZonesContext, createDropZones, inFrame, useDropZones, useHoveredStep, type Frame } from "./drop-zones.ts";
import { needsYou, useHostSettings, useOpenTaskScreen, useRefreshAll, useTaskSearch, useTrackerStatus, type BoardSearch } from "./hooks.ts";
import { ProviderSetup } from "./ProviderSetup.tsx";
import { openTaskSession, openTrackerSettings, showTracksCommand, takeTracksRequest } from "./host.ts";
import { newTaskDraft, useNewTaskDraft } from "./new-task-draft.ts";
import { NewTaskForm } from "./NewTaskForm.tsx";
import { boardShowsList, dragPaneShare, paneShare, paneWidth, usePaneShare } from "./pane-width.ts";
import { sidebarSurface } from "./sidebar-surface.ts";
import { useCaps } from "./platform.ts";
import { searchQuery, useSearchQuery } from "./search-query.ts";
import { FADE, ballColor } from "./style.ts";
import { InboxRow } from "./InboxRow.tsx";
import { TaskDetail } from "./TaskDetail.tsx";
import { TrackBoard } from "./TrackBoard.tsx";
import { TrackGrid } from "./TrackGrid.tsx";
import { TaskMenu } from "./TaskMenu.tsx";
import type { Rect } from "./popover.tsx";
import { TrackerUnavailable } from "./TrackerUnavailable.tsx";
import { TracksEditor } from "./tracks-editor/TracksEditor.tsx";
import { useTracks } from "./tracks.ts";
import { Button, Chip, Compact, ErrorText, IconButton, inputStyle, LinkButton, MergesLabel, SPACE, StatusMark, type StatusTone, TOUCH_TARGET, TYPE, WEIGHT } from "./ui.tsx";
import { hideHostClose } from "./web.ts";
import { useRemembered, useWidth } from "./remembered.ts";

/**
 * What takes this page's place instead of the board. The task open beside the board is in
 * `boardView`, shared by every Tasks page; these stay with the page, so a page underneath doesn't
 * open a second editor.
 */
type Pane =
  | { kind: "none" }
  /** The track editor, in place of the whole board (decision 41). */
  | { kind: "tracks"; trackId: string | null };

/** Horizontal page margin; lanes use the same so steps line up with headings. */
const GUTTER = 24;
const COMPACT_GUTTER = 16;

/**
 * Everything on one page: what needs you on top, then each track's steps stacked below.
 * Tracks without tasks fold into one line at the bottom. On compact layouts each track is a list
 * grouped by step, without drag, and New task is the only way to add a card (decision 31).
 */
export function BoardSurface(props: PluginSurfaceProps) {
  const root = useRef<View>(null);
  // The Tasks page is a place you go to from the sidebar, not a dialog, so Paseo's X doesn't belong on it (decision 48).
  useEffect(() => hideHostClose(root.current), []);
  const page = useBoardPage();
  const status = useTrackerStatus();
  const unavailable = status.data && status.data.kind !== "ok" ? status.data : null;
  // Until a default provider is saved, provider setup takes the board's place (decision 75). Settings that can't be read leave the board.
  const settings = useHostSettings().query;
  const sessions = settings.data?.sessions;
  const [skipped, setSkipped] = useState(false);
  const setup = !!sessions && !sessions.defaultProvider && !skipped;
  // Until the first reads answer, an empty page: the board would flash before setup or the unavailable card.
  // Only the first settings attempt counts, so its retries can't hold an unreadable read's board back for seconds.
  // A refetch resets failureCount, so a read that has already failed (errorUpdateCount) never blanks the board again.
  const waiting = (status.isPending && status.errorUpdateCount === 0) || (settings.isPending && settings.failureCount === 0 && settings.errorUpdateCount === 0);
  // Everything the board shows, the task pane and doc included, gets touch-sized controls on compact layouts.
  return (
    <Compact.Provider value={props.layout.compact}>
      <View ref={root} style={{ flex: 1 }}>
        {/* In place of the board: its empty lanes and New task would read as if every task were lost. */}
        {waiting ? (
          <View style={{ flex: 1, backgroundColor: props.theme.colors.surface0 }} />
        ) : unavailable ? (
          <TrackerUnavailable theme={props.theme} status={unavailable} />
        ) : setup ? (
          <ProviderSetup theme={props.theme} onSkip={() => setSkipped(true)} />
        ) : (
          <BoardPage.Provider value={page}>
            <Board {...props} />
          </BoardPage.Provider>
        )}
      </View>
    </Compact.Provider>
  );
}

function Board({ theme, layout, host, navigation }: PluginSurfaceProps) {
  const { colors } = theme;
  const caps = useCaps(layout, host);
  const tracks = useTracks();
  const { task: openId, project: pickedProject, showArchived, showDone, layout: trackLayout } = useBoardView();
  const [pane, setPane] = useState<Pane>({ kind: "none" });
  // Opened by Answer, so the detail starts at the reply form. Only on this page: one underneath mustn't take the focus.
  const [replyTo, setReplyTo] = useState<string | null>(null);
  // The New Task pane shows while the draft is open. Narrow reads: typing re-renders only the form.
  const draftId = useNewTaskDraft((d) => (d?.open ? d.id : null));
  const draftExpanded = useNewTaskDraft((d) => !!d?.expanded);
  const [dragging, setDragging] = useState(false);
  // The tracks whose Done shows every card ("Show N more"): the board fetches the rest of their Done.
  const [doneOpen, setDoneOpen] = useState<ReadonlySet<string>>(new Set());
  const toggleDone = useCallback(
    (trackId: string) =>
      setDoneOpen((open) => {
        const next = new Set(open);
        if (!next.delete(trackId)) next.add(trackId);
        return next;
      }),
    [],
  );
  const board = useBoardCards({ showDone, showArchived, doneOpen });
  // The poll's cards: the live tasks (CONTEXT.md), the only ones that change by themselves.
  const live = board.data?.tasks;
  // Over every card, not the poll: a task an agent moves into Done leaves the poll, and its carried card keeps the old step until the Done fetch shows the new one.
  const flashing = useStepFlashes(board.data ? board.cards : undefined);
  // Lanes and empty tracks a dragged card can land on, across tracks (decision 45).
  const dropZones = useMemo(createDropZones, []);
  // The Move sheet, for this task: a card's ⋯, a long-press on compact, a right-click on web.
  const [moving, setMoving] = useState<string | null>(null);
  // Where the board sits in the window, for the Move sheet to dim only the board: measured when it opens and when the window resizes.
  const boardColumn = useRef<View>(null);
  const [sheetFrame, setSheetFrame] = useState<Rect | null>(null);
  const win = useWindowDimensions();
  useEffect(() => {
    if (!moving) return setSheetFrame(null);
    boardColumn.current?.measureInWindow((x, y, width, height) => setSheetFrame({ x, y, width, height }));
  }, [moving, win.width, win.height]);
  // A desktop grid's task menu (decision 68), at its ⋯ in window coordinates.
  const [menu, setMenu] = useState<{ id: string; anchor: Rect } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const openMenu = useCallback((id: string, anchor: Rect) => setMenu({ id, anchor }), []);
  const gutter = layout.compact ? COMPACT_GUTTER : GUTTER;
  // So the board back from a doc screen, or narrowed by an opening pane, is laid out from its first frame (see `useWidth`).
  const surface = useWidth("board.surfaceWidth");
  const surfaceWidth = surface.width;
  // Squeezed by the pane, the board shows its tracks as the compact list, at desktop sizes.
  const column = useWidth("board.boardWidth", boardColumn);
  const boardWidth = column.width;
  const lists = layout.compact || boardShowsList(boardWidth);

  // The editor is desktop-only (decision 41): the command center offers it only on wide layouts.
  useEffect(() => showTracksCommand(!layout.compact), [layout.compact]);
  // "Edit tracks" from the command center opens a new board, which takes the request as it mounts.
  // The command is added at startup, before any board has told it the layout, so a compact board
  // drops a request instead.
  useEffect(() => {
    const request = takeTracksRequest();
    if (request && !layout.compact) setPane({ kind: "tracks", trackId: request.trackId });
    // Only on mount: a board already open sits below the one the command opens.
  }, []);

  // Set by SearchResult, which alone follows the typing, so a keystroke doesn't re-render the board.
  const [found, setFound] = useState<BoardSearch>({ query: "", ids: new Set(), cards: [], pending: false });
  // Settled tasks come as counts per project and track (decision 33): they make the chips, the summary's
  // "N done", the search's "of Y" and each Done's "Show N more", whichever of their cards are loaded.
  const projects = useMemo(() => {
    const byPath = new Map<string, string>();
    for (const t of live ?? []) byPath.set(t.projectPath, t.projectName);
    for (const g of board.settled) if (g.done > 0 || (showArchived && g.archived > 0)) byPath.set(g.projectPath, g.projectName);
    // Counted over the whole board, not the picked project or the search, so a chip says where you're waited on.
    const waiting = needsYou(live ?? []).filter(needsYouNow);
    return [...byPath].map(([path, name]) => ({ path, name, needsYou: waiting.filter((t) => t.projectPath === path).length }));
  }, [live, board.settled, showArchived]);
  // A pick whose project has no chip left reads as All projects, or the board would sit empty with nothing to clear it.
  const project = projects.some((p) => p.path === pickedProject) ? pickedProject : null;
  const groups = board.settled.filter((g) => project === null || g.projectPath === project);
  const settledDone = groups.reduce((n, g) => n + g.done, 0);
  const liveInProject = (live ?? []).filter((t) => project === null || t.projectPath === project);
  // Every task in scope, loaded or not: what a search's "of Y" counts.
  const total = liveInProject.length + settledDone + (showArchived ? groups.reduce((n, g) => n + g.archived, 0) : 0);
  // A search also shows the settled matches the poll doesn't carry, from the cards it sent (decision 42).
  const inProject = useMemo(
    () => mergeCards(board.cards, found.cards).filter((t) => (project === null || t.projectPath === project) && (showArchived || !t.archivedAt)),
    [board.cards, found.cards, project, showArchived],
  );
  const anyArchived = board.settled.some((g) => g.archived > 0);
  const anyDone = settledDone > 0 || inProject.some((t) => t.stepId === DONE.id);
  // A search narrows the project's tasks, so everything below reads `tasks` and shows only matches.
  // Cards have no definitions (decision 37): titles and keys match here and the daemon adds the
  // tasks whose definitions match (decision 42). Both go by the search that has landed, not what's
  // typed, so the board changes once per pause.
  const matcher = useMemo(() => taskMatcher(found.query), [found.query]);
  const tasks = useMemo(
    () => (matcher ? inProject.filter((t) => matcher(t) || found.ids.has(t.id)) : inProject),
    [inProject, matcher, found.ids],
  );
  const searching = matcher !== null;
  const show = (p: Pane) => {
    newTaskDraft.hide();
    setPane(p);
  };
  // Create and start that created the task but couldn't start it: shown under its Start session until another task opens.
  const [startNotice, setStartNotice] = useState<{ taskId: string; error: string } | null>(null);
  const openInPane = useCallback((id: string, reply: boolean) => {
    newTaskDraft.hide();
    setStartNotice(null);
    setPane({ kind: "none" });
    setReplyTo(reply ? id : null);
    boardView.set({ task: id });
  }, []);
  const openScreen = useOpenTaskScreen();
  const { compact } = layout;
  // Stable, so the memoized cards and rows don't re-render for them. On compact layouts a task is its own screen (decision 70). Answer needs nothing more: its reply form is right under the header.
  const open = useCallback((id: string) => (compact ? openScreen(id) : openInPane(id, false)), [compact, openScreen, openInPane]);
  const answer = useCallback((id: string) => (compact ? openScreen(id) : openInPane(id, true)), [compact, openScreen, openInPane]);
  const closeTask = () => boardView.set({ task: null });
  const create = (trackId: string) => {
    newTaskDraft.open({ trackId, projectPath: project ?? projects[0]?.path ?? null });
    setPane({ kind: "none" });
    closeTask();
  };

  const attention = needsYou(tasks);
  // Show done off takes Done off the tracks but not off Needs you or the summary. A search still finds
  // Done tasks (decision 42), and a failed Done action stays, since its Retry is on its card (decision 57).
  const onTracks = useMemo(
    () => (showDone || searching ? tasks : tasks.filter((t) => t.stepId !== DONE.id || t.wrapup?.state === "failed")),
    [tasks, showDone, searching],
  );
  const liveIds = new Set((live ?? []).map((t) => t.id));
  // The Done tasks a track counts but whose cards aren't loaded: in its counts and its "Show N more". None while
  // searching (the search sends its matches) or with Show done off.
  const unloadedDone = (trackId: string) => {
    if (!showDone || searching) return 0;
    const counted = groups.reduce((n, g) => n + (g.trackId === trackId ? g.done : 0), 0);
    const loaded = inProject.filter((t) => t.trackId === trackId && t.stepId === DONE.id && !t.archivedAt && !liveIds.has(t.id)).length;
    return Math.max(0, counted - loaded);
  };
  const busyTracks = tracks.list().filter((track) => onTracks.some((t) => t.trackId === track.id) || unloadedDone(track.id) > 0);
  // Every grid lines up with the others: the widest titles and the longest pipeline set the sizes (decision 68).
  const [naturals, setNaturals] = useRemembered<Readonly<Record<string, number>>>("board.naturals", {});
  const measured = useCallback((trackId: string, natural: number) => setNaturals((n) => (n[trackId] === natural ? n : { ...n, [trackId]: natural })), []);
  const gridShared = {
    natural: Math.max(0, ...busyTracks.map((track) => naturals[track.id] ?? 0)),
    steps: Math.max(0, ...busyTracks.map((track) => boardSteps(track, onTracks).length)),
  };
  const emptyTracks = tracks.list().filter((track) => !busyTracks.includes(track));

  const paneView = draftId ? (
    <DraftForm
      key={draftId}
      theme={theme}
      caps={caps}
      compact={layout.compact}
      onCreated={(id, { key, startError }) => {
        if (layout.compact) {
          openScreen(id, { key, startError: startError ?? undefined });
          return;
        }
        openInPane(id, false);
        if (startError) setStartNotice({ taskId: id, error: startError });
      }}
      onCancel={closeTask}
      onToggleExpand={layout.compact ? undefined : () => newTaskDraft.update({ expanded: !draftExpanded })}
    />
  ) : openId ? (
      <TaskDetail
        key={`${openId}:${replyTo === openId ? "reply" : ""}`}
        taskId={openId}
        focus={replyTo === openId ? "reply" : undefined}
        theme={theme}
        navigation={navigation}
        caps={caps}
        onClose={closeTask}
        onOpenTask={open}
        startError={startNotice?.taskId === openId ? startNotice.error : undefined}
        onExpand={(doc) => openScreen(openId, { doc })}
      />
    ) : null;

  // A pane open when the window narrowed, or the New Task form on a compact layout, replaces the board instead of
  // sitting beside it. The board stays mounted underneath, hidden, so its folds, Move sheet and the like are there when you come back.
  const hidden = layout.compact && !!paneView;
  // The board's vertical scroll, restored once its tasks are in, on a new page and when shown again.
  // Only the page showing stores it, and only while its board is visible. The track
  // editor unmounts the board's scroll view, so it restores again when it closes.
  const page = useContext(BoardPage)!;
  // Covered by a task screen, Paseo hides this page, which on the web drops its offset just as `hidden` does.
  const onTop = useOnTop();
  const scroll = useScrollRestore(false, () => boardView.scroll.y, pane.kind === "none" && !hidden && onTop && !board.isPending);

  // Before the compact check: an editor that's already open stays open when the window narrows, so a draft isn't lost.
  if (pane.kind === "tracks") {
    return <TracksEditor theme={theme} caps={caps} trackId={pane.trackId} onBack={() => setPane({ kind: "none" })} />;
  }

  // An expanded New Task form takes the board's place. The board slot stays (as null) so the
  // pane keeps its position in the tree and the form isn't remounted, which would lose the draft.
  const paneFull = !!draftId && draftExpanded;

  return (
    <DropZonesContext.Provider value={dropZones}>
      <SearchResult onChange={setFound} />
      <View ref={surface.ref} style={{ flex: 1, flexDirection: "row", backgroundColor: colors.surface0 }} onLayout={surface.onLayout}>
        {paneFull ? null : (
          <View
            ref={boardColumn}
            testID="board-column"
            style={{ flex: 1, display: hidden ? "none" : "flex" }}
            importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
            aria-hidden={hidden || undefined}
            onLayout={column.onLayout}
          >
          <ScrollView
            ref={scroll.ref}
            testID="board-scroll"
            style={{ flex: 1 }}
            scrollEnabled={!dragging}
            onScroll={(e) => {
              const { contentOffset, layoutMeasurement } = e.nativeEvent;
              // A page Paseo hides on the way out reports 0 as it goes, at no height.
              if (scroll.scrolled(contentOffset.y) && !hidden && boardView.showing(page) && layoutMeasurement.height > 0) boardView.scroll.y = contentOffset.y;
            }}
            scrollEventThrottle={32}
            onLayout={scroll.onLayout}
            onContentSizeChange={scroll.onContentSizeChange}
            contentContainerStyle={{ paddingTop: layout.compact ? SPACE.md : SPACE.sm, paddingBottom: SPACE.xxxl, gap: layout.compact ? SPACE.xxl : SPACE.xxxl }}>
            <View style={{ paddingHorizontal: gutter, gap: SPACE.md }}>
              {/* The counts are the page's heading (decision 81): the screen's title already says Multitrack. */}
              <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.md }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Summary tasks={searching ? tasks.filter((t) => !t.archivedAt) : liveInProject} done={settledDone} theme={theme} compact={layout.compact} search={searching ? { query: found.query, of: total } : null} />
                </View>
                {layout.compact ? null : <LayoutSwitch theme={theme} value={trackLayout} />}
                {layout.compact ? null : <SearchField theme={theme} fullWidth={false} pending={found.pending} />}
                <Button theme={theme} kind="primary" label="New task" onPress={() => create(defaultTrack(tracks)?.id ?? "feature")} />
                <IconButton theme={theme} icon="Settings" hint="Multitrack settings" onPress={openTrackerSettings} />
              </View>
              {layout.compact ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.md }}>
                  <View style={{ flex: 1 }} />
                  <LayoutSwitch theme={theme} value={trackLayout} />
                </View>
              ) : null}
              {/* Too narrow to share the title's row; it still sits above the project chips, since it narrows everything below. */}
              {layout.compact ? <SearchField theme={theme} fullWidth pending={found.pending} /> : null}
              {projects.length > 1 || anyArchived || anyDone ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
                  {projects.length > 1 ? (
                    <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", flexShrink: 1, gap: SPACE.sm }}>
                      <Chip theme={theme} radio label="All projects" selected={project === null} onPress={() => boardView.set({ project: null })} />
                      {projects.map((p) => (
                        <Chip key={p.path} theme={theme} radio label={p.name} needsYou={p.needsYou} selected={project === p.path} onPress={() => boardView.set({ project: p.path })} />
                      ))}
                    </View>
                  ) : null}
                  {anyDone ? <Chip theme={theme} toggle label="Show done" selected={showDone} onPress={() => boardView.set({ showDone: !showDone })} /> : null}
                  {anyArchived ? <Chip theme={theme} toggle label="Show archived" selected={showArchived} onPress={() => boardView.set({ showArchived: !showArchived })} /> : null}
                </View>
              ) : null}
              <ErrorText theme={theme} error={board.error} />
              <ErrorText theme={theme} error={board.data?.prNotice} />
              {tracks.errors.map((e) => (
                <ErrorText key={e.file} theme={theme} error={`Track file ${e.file}: ${e.error}`} />
              ))}
              {board.data?.recipeErrors.map((e) => (
                <ErrorText key={`recipe:${e.file}`} theme={theme} error={`Project file ${e.file}: ${e.error}`} />
              ))}
              {board.data?.recipeErrors.length ? <LinkButton theme={theme} label="Open settings" hint="Open Multitrack's settings" onPress={openTrackerSettings} /> : null}
            </View>

            {/* The last results fade while the next search is on its way, rather than vanishing. */}
            <View style={[{ gap: SPACE.xxl }, found.pending ? { opacity: PENDING_OPACITY } : null, caps.web ? FADE : null]}>
            {/* The tracks come only from the server: until they do, there's no board to lay out. */}
            {board.isPending || !tracks.loaded ? (
              <Text style={{ color: colors.foregroundMuted, paddingHorizontal: gutter }}>Loading…</Text>
            ) : total === 0 && inProject.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, paddingHorizontal: gutter }}>No tasks yet. Create one to get started.</Text>
            ) : searching && tasks.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, paddingHorizontal: gutter }}>{`No tasks match "${found.query}"`}</Text>
            ) : (
              <>
                <NeedsYou tasks={attention} searching={searching} theme={theme} compact={layout.compact} gutter={gutter} showProject={projects.length > 1} navigation={navigation} openId={openId} onOpen={open} onAnswer={answer} />
                {busyTracks.map((track) =>
                  trackLayout === "grid" ? (
                    <View key={track.id} style={{ gap: SPACE.md }}>
                      <TrackHeader track={track} tasks={onTracks} unloadedDone={unloadedDone(track.id)} theme={theme} gutter={gutter} onEdit={layout.compact ? undefined : () => show({ kind: "tracks", trackId: track.id })} />
                      <TrackGrid
                        track={track}
                        tasks={onTracks}
                        theme={theme}
                        gutter={gutter}
                        showProject={projects.length > 1}
                        revealAll={searching}
                        openId={openId}
                        menuId={menu?.id ?? null}
                        shared={gridShared}
                        onMeasure={measured}
                        onMenu={layout.compact ? undefined : openMenu}
                        onOpen={open}
                        onMove={setMoving}
                        doneOpen={doneOpen.has(track.id)}
                        onToggleDone={() => toggleDone(track.id)}
                        unloadedDone={unloadedDone(track.id)}
                      />
                    </View>
                  ) : lists ? (
                    <CompactTrack
                      key={track.id}
                      track={track}
                      tasks={onTracks}
                      theme={theme}
                      gutter={gutter}
                      showProject={projects.length > 1}
                      revealAll={searching}
                      openId={openId}
                      onOpen={open}
                      onMove={setMoving}
                      doneOpen={doneOpen.has(track.id)}
                      onToggleDone={() => toggleDone(track.id)}
                      unloadedDone={unloadedDone(track.id)}
                    />
                  ) : (
                    <Lane
                      key={track.id}
                      track={track}
                      tasks={onTracks}
                      theme={theme}
                      showProject={projects.length > 1}
                      revealAll={searching}
                      onOpen={open}
                      // A track that merges on its own takes only tasks created for a PR, which New task can't make.
                      onCreate={track.merges ? undefined : () => create(track.id)}
                      onEdit={() => show({ kind: "tracks", trackId: track.id })}
                      onDragChange={setDragging}
                      onMenu={setMoving}
                      flashing={flashing}
                      doneOpen={doneOpen.has(track.id)}
                      onToggleDone={() => toggleDone(track.id)}
                      unloadedDone={unloadedDone(track.id)}
                    />
                  ),
                )}
              </>
            )}
            </View>

            {/* While searching, a track without a match is hidden rather than listed as having nothing yet. */}
            {!board.isPending && tracks.loaded && emptyTracks.length > 0 && !layout.compact && !searching ? (
              <View style={{ paddingHorizontal: GUTTER, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE.md }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>
                  {dragging ? "Drop on a track to move the task to its Backlog" : busyTracks.length > 0 ? "Other tracks" : "Tracks"}
                </Text>
                {emptyTracks.map((track) => (
                  <EmptyTrackDrop key={track.id} track={track} theme={theme} dragging={dragging}>
                    {track.merges ? (
                      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{track.name}</Text>
                    ) : (
                      <LinkButton theme={theme} label={`+ ${track.name}`} hint={`New ${track.name} task: ${track.description}`} onPress={() => create(track.id)} />
                    )}
                  </EmptyTrackDrop>
                ))}
                {/* A track's own Edit track is in its header, which an empty track doesn't have; on an empty board this is the way in. */}
                <LinkButton theme={theme} muted label="Edit tracks" onPress={() => show({ kind: "tracks", trackId: null })} />
              </View>
            ) : null}
          </ScrollView>
          {/* A task that left the board (deleted, filtered out) takes its sheet with it. Shown once the board is measured, so it never flashes over the whole window. */}
          {moving && sheetFrame && tasks.some((t) => t.id === moving) ? (
            <MoveSheet key={moving} taskId={moving} theme={theme} navigation={navigation} compact={layout.compact} frame={sheetFrame} onClose={() => setMoving(null)} />
          ) : null}
          {menu ? <BoardTaskMenu menu={menu} tasks={tasks} theme={theme} navigation={navigation} onOpen={open} onMoreOptions={(id) => (setMenu(null), setMoving(id))} onClose={closeMenu} /> : null}
          </View>
        )}
        {paneView && layout.compact ? (
          <View style={{ flex: 1 }}>{paneView}</View>
        ) : paneView ? (
          <ResizablePane full={paneFull} surfaceWidth={surfaceWidth} theme={theme} web={caps.web}>
            {paneView}
          </ResizablePane>
        ) : null}
      </View>
    </DropZonesContext.Provider>
  );
}

/** `first`'s cards, then `more`'s that `first` doesn't hold: the poll's card is the fresher one. */
function mergeCards(first: readonly CardView[], more: readonly CardView[]): CardView[] {
  if (more.length === 0) return [...first];
  const ids = new Set(first.map((t) => t.id));
  return [...first, ...more.filter((t) => !ids.has(t.id))];
}

/** The task menu for the task it was opened on, gone with the task if it left the board. */
function BoardTaskMenu({
  menu,
  tasks,
  theme,
  navigation,
  onOpen,
  onMoreOptions,
  onClose,
}: {
  menu: { id: string; anchor: Rect };
  tasks: CardView[];
  theme: PluginTheme;
  navigation: PluginSurfaceProps["navigation"];
  onOpen: (id: string) => void;
  onMoreOptions: (id: string) => void;
  onClose: () => void;
}) {
  const task = tasks.find((t) => t.id === menu.id);
  if (!task) return null;
  const session = navigation && task.currentAgentId && task.workspaceId ? { workspaceId: task.workspaceId, agentId: task.currentAgentId } : null;
  return (
    <TaskMenu
      task={task}
      theme={theme}
      anchor={menu.anchor}
      onOpen={onOpen}
      onOpenSession={session ? () => openTaskSession(navigation!, session, { compact: false }) : undefined}
      onMoreOptions={onMoreOptions}
      onClose={onClose}
    />
  );
}

/** An empty track's link is a drop target too: a card dropped on it moves to that track's Backlog. */
function EmptyTrackDrop({ track, theme, dragging, children }: { track: Track; theme: PluginTheme; dragging: boolean; children: ReactNode }) {
  const zones = useDropZones();
  const hovered = useHoveredStep(zones, track.id) !== null;
  const ref = useRef<View>(null);
  const frame = useRef<Frame>({ x: 0, y: 0, width: 0, height: 0 });
  const trackId = track.id;
  useEffect(
    () =>
      zones.add({
        measure: () =>
          ref.current?.measureInWindow((x, y, width, height) => {
            frame.current = { x, y, width, height };
          }),
        at: (x, y) => (inFrame(frame.current, x, y) ? { trackId, stepId: BACKLOG.id } : null),
      }),
    [zones, trackId],
  );
  return (
    <View
      ref={ref}
      style={{
        borderRadius: 8,
        borderWidth: 1,
        borderColor: hovered ? theme.colors.accent : dragging ? theme.colors.border : "transparent",
        paddingHorizontal: SPACE.sm,
        paddingVertical: SPACE.xs,
      }}
    >
      {children}
    </View>
  );
}

const SEARCH_WIDTH = 220;
const PENDING_OPACITY = 0.55;

/** The board's search (decision 42). Holds no state: the query lives in `searchQuery`. */
function SearchField({ theme, fullWidth, pending }: { theme: PluginTheme; fullWidth: boolean; pending: boolean }) {
  const query = useSearchQuery();
  const clear = () => searchQuery.set("");
  return (
    <View style={{ width: fullWidth ? "100%" : SEARCH_WIDTH, justifyContent: "center" }}>
      <TextInput
        accessibilityLabel="Search tasks"
        placeholder="Search tasks"
        placeholderTextColor={theme.colors.foregroundMuted}
        value={query}
        onChangeText={searchQuery.set}
        // react-native-web reports Escape here on keydown, so the field clears itself without a
        // document listener that could take Escape from other editors. There's no Escape on native; ✕ covers it.
        onKeyPress={(e) => {
          if (e.nativeEvent.key === "Escape") clear();
        }}
        style={[inputStyle(theme), { paddingRight: query ? (pending ? SPACE.xxxl + SPACE.xxl : SPACE.xxxl) : SPACE.md }, fullWidth ? { minHeight: TOUCH_TARGET } : null]}
      />
      {pending ? (
        <ActivityIndicator accessibilityLabel="Searching" size="small" color={theme.colors.foregroundMuted} style={{ position: "absolute", right: 32 }} />
      ) : null}
      {query ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Clear search"
          onPress={clear}
          hitSlop={8}
          style={({ pressed }) => ({ position: "absolute", right: 8, opacity: pressed ? 0.5 : 1 })}
        >
          <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** Follows the typed search and hands the board only what has landed (decision 42), so typing re-renders this, not the board. */
function SearchResult({ onChange }: { onChange: (found: BoardSearch) => void }) {
  const found = useTaskSearch(useSearchQuery());
  const { query, ids, pending } = found;
  // `cards` changes with `ids`, so it needs no dependency of its own.
  // Before paint, so a board mounted with a search in place doesn't show its unfiltered tasks first.
  useLayoutEffect(() => onChange(found), [query, ids, pending]);
  return null;
}

/** How far the pane's drag strip reaches either side of its border. */
const RESIZE_HANDLE_REACH = 4;

/**
 * The side pane, resizable by dragging its left border. Paseo only gives its own panels a resize
 * handle; a surface gets none (decision 32). It holds the width itself, so a drag re-renders the
 * pane but not the board.
 */
function ResizablePane({ full, surfaceWidth, theme, web, children }: { full: boolean; surfaceWidth: number; theme: PluginTheme; web: boolean; children: ReactNode }) {
  const width = paneWidth(usePaneShare(), surfaceWidth);
  // The responder is created once; it reads the latest props through this ref.
  const latest = useRef({ width, surfaceWidth });
  latest.current = { width, surfaceWidth };
  const start = useRef(width);
  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderGrant: () => {
        start.current = latest.current.width;
      },
      onPanResponderMove: (_e, g) => paneShare.set(dragPaneShare(start.current, g.dx, latest.current.surfaceWidth)),
      onPanResponderTerminationRequest: () => false,
    }),
  ).current;
  // `cursor: col-resize` and `userSelect` only exist on react-native-web.
  const handleStyle = { position: "absolute", top: 0, bottom: 0, left: -RESIZE_HANDLE_REACH, width: RESIZE_HANDLE_REACH * 2, zIndex: 1, ...(web ? { cursor: "col-resize", userSelect: "none" } : null) } as ViewStyle;
  // Full (the expanded New Task form) keeps this same element, so the form isn't remounted.
  return (
    <View style={full ? { flex: 1 } : { width, borderLeftWidth: 1, borderLeftColor: theme.colors.border, backgroundColor: sidebarSurface(theme, web) }}>
      {children}
      {full ? null : <View {...responder.panHandlers} role="separator" aria-label="Resize pane" aria-orientation="vertical" style={handleStyle} />}
    </View>
  );
}

/** The New Task form over the app's draft. Its own component so only it re-renders as you type. */
function DraftForm({ compact, ...props }: Omit<Parameters<typeof NewTaskForm>[0], "draft" | "onChange"> & { compact: boolean }) {
  const draft = useNewTaskDraft((d) => d);
  if (!draft) return null;
  // Compact layouts are full-screen already, so the draft shows collapsed there but keeps its Expand.
  return <NewTaskForm {...props} draft={compact ? { ...draft, expanded: false } : draft} onChange={newTaskDraft.update} />;
}

const SUMMARY: { states: BallState[]; label: (n: number) => string; tone: BallState }[] = [
  { states: ["needs_me", "failed"], label: (n) => (n === 1 ? "needs you" : "need you"), tone: "needs_me" },
  { states: ["working"], label: () => "working", tone: "working" },
  { states: ["idle", "backlog"], label: () => "waiting", tone: "idle" },
  { states: ["done"], label: () => "done", tone: "done" },
];

/**
 * The board's heading: one line of counts, e.g. "2 need you · 1 working · 3 waiting". While a search is
 * active it says how much the search hides instead, so a forgotten query can't hide tasks silently.
 * Parked items are left out, so "need you" matches the sidebar count. `done` adds the settled Done tasks,
 * which come as counts, not among `tasks`.
 */
function Summary({ tasks, done, theme, compact, search }: { tasks: CardView[]; done: number; theme: PluginTheme; compact: boolean; search: { query: string; of: number } | null }) {
  if (search) {
    return (
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.row }} numberOfLines={compact ? undefined : 1}>
        Showing {tasks.length} of {search.of} tasks matching "{search.query}"
      </Text>
    );
  }
  const parts = SUMMARY.map((s) => ({ ...s, n: tasks.filter((t) => !t.parked && s.states.includes(t.ball.state)).length + (s.tone === "done" ? done : 0) })).filter((s) => s.n > 0);
  const heading = { color: theme.colors.foreground, fontSize: compact ? TYPE.title : TYPE.page, fontWeight: WEIGHT.semibold, letterSpacing: -0.3 };
  if (parts.length === 0) return <Text accessibilityRole="header" style={heading}>Nothing in progress</Text>;
  return (
    // On a phone the counts share their row with New task and settings, so they wrap rather than cut off.
    <Text accessibilityRole="header" style={heading} numberOfLines={compact ? undefined : 1}>
      {parts.map((p, i) => (
        <Text key={p.tone}>
          {i > 0 ? "  ·  " : ""}
          <Text style={{ color: ballColor(p.tone, theme), fontWeight: WEIGHT.semibold }}>{p.n}</Text> {p.label(p.n)}
        </Text>
      ))}
    </Text>
  );
}

/** Tasks where the ball is in your court, newest first, as one inbox. They also appear in their track below. */
function NeedsYou({
  tasks,
  searching,
  theme,
  compact,
  gutter,
  showProject,
  navigation,
  openId,
  onOpen,
  onAnswer,
}: {
  tasks: CardView[];
  /** A search is narrowing the board, so an empty list says nothing about the tasks it hides. */
  searching: boolean;
  theme: PluginTheme;
  compact: boolean;
  gutter: number;
  showProject: boolean;
  navigation: PluginSurfaceProps["navigation"];
  /** The task whose detail is open beside the board. */
  openId: string | null;
  onOpen: (id: string) => void;
  onAnswer: (id: string) => void;
}) {
  const { colors } = theme;
  // The rows are memoized, so they get the same handlers on every render.
  const openRow = useCallback((t: CardView) => onOpen(t.id), [onOpen]);
  const answerRow = useCallback((t: CardView) => onAnswer(t.id), [onAnswer]);
  const openSession = useCallback(
    (t: CardView) => navigation && openTaskSession(navigation, { workspaceId: t.workspaceId!, agentId: t.currentAgentId! }, { compact }),
    [navigation, compact],
  );
  const openWorkspace = useCallback((t: CardView) => navigation?.openWorkspace({ workspaceId: t.workspaceId! }), [navigation]);
  const park = useRpc(taskParkRpc);
  const unpark = useRpc(taskUnparkRpc);
  const refresh = useRefreshAll();
  // The ball the row showed goes with the park: if it has changed since, the park doesn't hold, so nothing new is hidden.
  const parking = useMutation({
    mutationFn: ({ id, parked, ball: { state, reason, since } }: CardView) => (parked ? unpark({ id }) : park({ id, ball: { state, reason, since } })),
    onSuccess: refresh,
  });
  const { mutate: togglePark } = parking;
  const { showParked } = useBoardView();
  // `tasks` is already narrowed by the search, so N counts only the parked matches.
  const waiting = tasks.filter((t) => !t.parked);
  const parked = tasks.filter((t) => t.parked);
  const shown = showParked ? [...waiting, ...parked] : waiting;
  return (
    <View style={{ paddingHorizontal: gutter, gap: SPACE.md }}>
      <SectionHeader theme={theme} title="Needs you" count={waiting.length} tone={waiting.length > 0 ? "needs_me" : "done"} />
      {waiting.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.row }}>{searching ? "None of the matches need you." : "You're all caught up."}</Text>
      ) : null}
      {shown.length > 0 || parked.length > 0 ? (
        <View style={{ backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border, borderRadius: compact ? 12 : 10, overflow: "hidden" }}>
          {shown.map((t, i) => (
            <View key={t.id} style={i > 0 ? { borderTopWidth: 1, borderTopColor: colors.border } : undefined}>
              <InboxRow
                task={t}
                theme={theme}
                open={t.id === openId}
                onOpen={openRow}
                onAnswer={answerRow}
                onOpenSession={navigation && t.currentAgentId && t.workspaceId ? openSession : undefined}
                onOpenWorkspace={navigation && t.workspaceId ? openWorkspace : undefined}
                showProject={showProject}
                onTogglePark={togglePark}
              />
            </View>
          ))}
          {parked.length > 0 ? (
            <View style={{ flexDirection: "row", justifyContent: "center", paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm, ...(shown.length > 0 ? { borderTopWidth: 1, borderTopColor: colors.border } : null) }}>
              <LinkButton theme={theme} muted label={showParked ? "Hide parked" : `+ ${parked.length} parked`} onPress={() => boardView.set({ showParked: !showParked })} />
            </View>
          ) : null}
        </View>
      ) : null}
      <ErrorText theme={theme} error={parking.error} />
    </View>
  );
}

function Lane({
  track,
  tasks,
  theme,
  showProject,
  revealAll,
  onOpen,
  onCreate,
  onEdit,
  onDragChange,
  onMenu,
  flashing,
  doneOpen,
  onToggleDone,
  unloadedDone,
}: {
  track: Track;
  tasks: CardView[];
  theme: PluginTheme;
  showProject: boolean;
  revealAll: boolean;
  doneOpen: boolean;
  onToggleDone: () => void;
  unloadedDone: number;
  onOpen: (id: string) => void;
  onCreate?: () => void;
  onEdit: () => void;
  onDragChange: (dragging: boolean) => void;
  onMenu: (id: string) => void;
  flashing: ReadonlySet<string>;
}) {
  const mine = tasks.filter((t) => t.trackId === track.id);
  // The dragged card is drawn inside this lane; lifted, it stays above the lanes below it.
  const [dragging, setDragging] = useState(false);
  return (
    <View style={{ gap: SPACE.md, zIndex: dragging ? 1 : 0 }}>
      <TrackHeader track={track} tasks={tasks} unloadedDone={unloadedDone} theme={theme} gutter={GUTTER} onEdit={onEdit} />
      <TrackBoard
        track={track}
        tasks={mine}
        theme={theme}
        showProject={showProject}
        revealAll={revealAll}
        onOpen={onOpen}
        onCreate={onCreate}
        onMenu={onMenu}
        flashing={flashing}
        doneOpen={doneOpen}
        onToggleDone={onToggleDone}
        unloadedDone={unloadedDone}
        onDragChange={(d) => {
          setDragging(d);
          onDragChange(d);
        }}
      />
    </View>
  );
}

/** A lane's or a grid's heading: the track's name, count, description and how many agents work on it. */
function TrackHeader({ track, tasks, unloadedDone, theme, gutter, onEdit }: { track: Track; tasks: CardView[]; unloadedDone: number; theme: PluginTheme; gutter: number; onEdit?: () => void }) {
  const mine = tasks.filter((t) => t.trackId === track.id);
  const working = mine.filter((t) => t.ball.state === "working").length;
  return (
    <View style={{ paddingHorizontal: gutter, flexDirection: "row", alignItems: "center", gap: SPACE.md }}>
      <SectionHeader theme={theme} title={track.name} count={mine.filter((t) => !t.archivedAt).length + unloadedDone} />
      {track.merges ? <MergesLabel theme={theme} style={{ fontSize: TYPE.meta }} /> : null}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.row, flexShrink: 1 }} numberOfLines={1}>
        {track.description}
      </Text>
      {working > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
          <StatusMark theme={theme} tone="working" size={12} />
          <Text style={{ color: ballColor("working", theme), fontSize: TYPE.meta }}>{`${working} working`}</Text>
        </View>
      ) : null}
      <View style={{ flex: 1 }} />
      {onEdit ? <LinkButton theme={theme} muted label="Edit track" hint={`Edit ${track.name} track`} onPress={onEdit} /> : null}
    </View>
  );
}

const LAYOUTS = [
  { value: "grid", label: "Grid", icon: "List" },
  // The icon Paseo's sidebar gives Tasks.
  { value: "lanes", label: "Lanes", icon: "Kanban" },
] as const;

/** Grid or Lanes for every track, as one two-way switch of icons (decision 68). Kept in `boardView`, so a new Tasks page shows what the last one did. */
function LayoutSwitch({ theme, value }: { theme: PluginTheme; value: "lanes" | "grid" }) {
  const { colors } = theme;
  const side = useContext(Compact) ? TOUCH_TARGET : 30;
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Board layout" style={{ flexDirection: "row", borderWidth: 1, borderColor: colors.border, borderRadius: 6, overflow: "hidden" }}>
      {LAYOUTS.map((l) => {
        const selected = value === l.value;
        return (
          <Pressable
            key={l.value}
            accessibilityRole="radio"
            accessibilityLabel={l.label}
            aria-checked={selected}
            onPress={() => boardView.set({ layout: l.value })}
            style={({ pressed }) => ({
              // Inside the 1 px border, so the switch is as tall as the buttons beside it.
              width: side,
              height: side - 2,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: selected ? colors.surface2 : "transparent",
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Icon name={l.icon} size={15} color={selected ? colors.foreground : colors.foregroundMuted} />
          </Pressable>
        );
      })}
    </View>
  );
}

function SectionHeader({ theme, title, count, tone }: { theme: PluginTheme; title: string; count: number; tone?: StatusTone }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, flexShrink: 0 }}>
      {tone ? <StatusMark theme={theme} tone={tone} /> : null}
      <Text style={{ color: theme.colors.foreground, fontSize: TYPE.title, fontWeight: WEIGHT.semibold }} numberOfLines={1}>
        {title}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.body }}>{count}</Text>
    </View>
  );
}
