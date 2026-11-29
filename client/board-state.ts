import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { LayoutChangeEvent, ScrollView } from "react-native";
import { scrollSize } from "./web.ts";

/** What the Tasks page shows, beyond the folds and the search: the task open beside the board and the filters. */
export interface BoardView {
  task: string | null;
  project: string | null;
  showArchived: boolean;
  /** Done tasks on the board; off, they leave it, so finished work doesn't crowd what's live (decision 68). */
  showDone: boolean;
  /** Each track as lanes of steps, or as a grid of rows (decision 68). */
  layout: "lanes" | "grid";
  /** Needs you's "+ N parked" is open, listing the parked items. */
  showParked: boolean;
}

const INITIAL: BoardView = { task: null, project: null, showArchived: false, showDone: false, layout: "grid", showParked: false };

export function createBoardViewStore() {
  let view = INITIAL;
  const listeners = new Set<() => void>();
  // Mounted pages (Tasks pages and task screens), oldest first. Paseo pushes a new one each time and keeps the old ones below.
  const pages: object[] = [];
  const notify = () => listeners.forEach((l) => l());
  return {
    get: () => view,
    set(patch: Partial<BoardView>) {
      view = { ...view, ...patch };
      notify();
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** The last offsets the showing page had: the board's, and each lane's on desktop. */
    scroll: { y: 0, x: new Map<string, number>() },
    addPage(page: object): () => void {
      pages.push(page);
      notify();
      return () => {
        pages.splice(pages.indexOf(page), 1);
        notify();
      };
    },
    /** The newest page is the one on top, so only it may store scroll offsets. */
    showing: (page: object | null) => page !== null && pages.at(-1) === page,
    /** Whether a newer page is mounted over this one. A page not registered yet is about to be the newest. */
    covered: (page: object) => pages.includes(page) && pages.at(-1) !== page,
    reset() {
      view = INITIAL;
      this.scroll.y = 0;
      this.scroll.x.clear();
      notify();
    },
  };
}

/**
 * The app's board view. Module-level rather than component state, like the folds and the search:
 * a page pushed by "← Tasks" or the sidebar, and a board remounted after a full-page doc, show what
 * you left. It lives as long as the client bundle, so an app reload resets it (decision 31).
 */
export const boardView = createBoardViewStore();

export function useBoardView(): BoardView {
  return useSyncExternalStore(boardView.subscribe, boardView.get);
}

/** Registers this page for as long as it's mounted; its token tells whether it's the one showing. */
export function useBoardPage(): object {
  const [page] = useState(() => ({}));
  useEffect(() => boardView.addPage(page), [page]);
  return page;
}

/** The page a view is on, so a lane can tell whether to store its scroll offset. Null on a workspace's Task panel. */
export const BoardPage = createContext<object | null>(null);

/** Whether this is on the page showing, or off the pages altogether (a workspace's Task panel). */
export function useOnTop(): boolean {
  const page = useContext(BoardPage);
  return useSyncExternalStore(boardView.subscribe, () => page === null || !boardView.covered(page));
}

/**
 * Scrolls a scroll view to `target()` once it's `ready` and laid out. Content still too short is
 * clamped, so it tries again as the content grows, until it gets there or you scroll yourself.
 * Not ready (hidden, say) starts over: a web scroll view hidden with `display: none` drops its offset.
 */
export function useScrollRestore(horizontal: boolean, target: () => number, ready: boolean) {
  const ref = useRef<ScrollView>(null);
  const size = useRef({ viewport: 0, content: 0 });
  const restored = useRef(false);
  // Read live: react-native-web reports a scroll's end 100 ms later, through the handler of the render it started in.
  const readyNow = useRef(ready);
  readyNow.current = ready;
  // Where the last try left it, so its own scroll event isn't taken for yours.
  const landed = useRef(0);
  // Bumped each time it stops being ready. A scroll's end reported late by a scroll view since unmounted
  // or hidden comes through a handler of an earlier generation, and is neither yours nor a restore.
  const generation = useRef(0);
  const rendered = generation.current;
  const restore = () => {
    const { viewport, content } = size.current;
    if (restored.current || !ready || viewport === 0) return;
    const to = target();
    landed.current = Math.max(0, Math.min(to, content - viewport));
    restored.current = landed.current === to;
    ref.current?.scrollTo(horizontal ? { x: to, animated: false } : { y: to, animated: false });
  };
  // onLayout and onContentSizeChange report after paint, so a page built again would show once at the top
  // and then jump to where you were. On the web the sizes are already there before paint.
  useLayoutEffect(() => {
    const measured = scrollSize(ref.current);
    if (!measured || measured.width === 0 || measured.height === 0) return;
    size.current = horizontal ? { viewport: measured.width, content: measured.scrollWidth } : { viewport: measured.height, content: measured.scrollHeight };
    restore();
  }, [ready]);
  useEffect(() => {
    if (ready) return restore();
    restored.current = false;
    landed.current = 0;
    generation.current++;
  }, [ready]);
  return {
    ref,
    onLayout: (e: LayoutChangeEvent) => {
      size.current.viewport = horizontal ? e.nativeEvent.layout.width : e.nativeEvent.layout.height;
      restore();
    },
    onContentSizeChange: (width: number, height: number) => {
      size.current.content = horizontal ? width : height;
      restore();
    },
    /** Whether a scroll event's `offset` is yours to store, and not a restore still on its way. */
    scrolled(offset: number): boolean {
      // Not ready, it's not yours either, and it mustn't count as scrolling yourself, or the next restore is skipped.
      if (!readyNow.current || rendered !== generation.current) return false;
      if (restored.current) return true;
      if (Math.abs(offset - landed.current) < 1) return false;
      restored.current = true;
      return true;
    },
  };
}
