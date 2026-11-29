import { useSyncExternalStore } from "react";

/**
 * The board's side pane (a task's detail, or the New Task form) takes a share of the board rather
 * than a fixed width, so it suits any window. Both panes use the one share, so switching between
 * them doesn't jump.
 */
export const DEFAULT_PANE_SHARE = 0.4;
export const PANE_MIN_WIDTH = 320;
/** The board keeps at least this much beside the pane, like Paseo's own center area. */
export const BOARD_MIN_WIDTH = 400;
/** Stands in for the surface's width until it has been measured. */
const UNMEASURED_SURFACE_WIDTH = 1050;

const measured = (surfaceWidth: number) => (surfaceWidth > 0 ? surfaceWidth : UNMEASURED_SURFACE_WIDTH);

function clamp(width: number, surface: number): number {
  return Math.round(Math.min(Math.max(PANE_MIN_WIDTH, surface - BOARD_MIN_WIDTH), Math.max(PANE_MIN_WIDTH, width)));
}

/** Under this, the board beside a pane shows its tracks as lists rather than lanes. */
const BOARD_LIST_WIDTH = 640;

/** Whether the board, at its measured width, shows the compact track list; unmeasured (0), it shows lanes. */
export function boardShowsList(boardWidth: number): boolean {
  return boardWidth > 0 && boardWidth < BOARD_LIST_WIDTH;
}



/** The pane's width for a share of the board, kept at its minimum and leaving the board room. */
export function paneWidth(share: number, surfaceWidth: number): number {
  const surface = measured(surfaceWidth);
  return clamp(share * surface, surface);
}

/** The pane's border sits on its left, so dragging left (negative `dx`) widens it. Returns the new share. */
export function dragPaneShare(startWidth: number, dx: number, surfaceWidth: number): number {
  const surface = measured(surfaceWidth);
  return clamp(startWidth - dx, surface) / surface;
}

/** The share the user dragged to, kept for as long as the client bundle lives. */
export function createPaneShareStore() {
  let share = DEFAULT_PANE_SHARE;
  const listeners = new Set<() => void>();
  return {
    share: () => share,
    set(next: number) {
      share = next;
      listeners.forEach((l) => l());
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const paneShare = createPaneShareStore();

export function usePaneShare(): number {
  return useSyncExternalStore(paneShare.subscribe, paneShare.share);
}
