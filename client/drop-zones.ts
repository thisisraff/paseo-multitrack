import { createContext, useContext, useMemo, useSyncExternalStore } from "react";

/** Where a dragged card would land: a step of a track, not necessarily the card's own (decision 45). */
export interface DropTarget {
  trackId: string;
  stepId: string;
}

export interface Frame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A place on the board a card can be dropped on: a lane's steps, or an empty track's link. */
export interface DropZone {
  /** Re-reads where the zone is on screen. Called as a drag starts, since the page can't scroll during one. */
  measure(): void;
  /** The target under the pointer, in window coordinates, when the pointer is over this zone. */
  at(x: number, y: number): DropTarget | null;
}

export interface DropZones {
  add(zone: DropZone): () => void;
  measure(): void;
  at(x: number, y: number): DropTarget | null;
  /** The target a drag is over, for highlighting. Only set when dropping there would move the card. */
  hover(target: DropTarget | null): void;
  hovered(): DropTarget | null;
  subscribe(listener: () => void): () => void;
}

/**
 * The board's drop zones. A drag stays with the lane it started in (its card holds the gesture),
 * so each lane and empty track registers here and the dragging lane asks which one is under the pointer.
 */
export function createDropZones(): DropZones {
  const zones = new Set<DropZone>();
  const listeners = new Set<() => void>();
  let hovered: DropTarget | null = null;
  return {
    add(zone) {
      zones.add(zone);
      return () => void zones.delete(zone);
    },
    measure() {
      for (const zone of zones) zone.measure();
    },
    at(x, y) {
      for (const zone of zones) {
        const target = zone.at(x, y);
        if (target) return target;
      }
      return null;
    },
    hover(target) {
      if (sameTarget(target, hovered)) return;
      hovered = target;
      for (const listener of listeners) listener();
    },
    hovered: () => hovered,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export function sameTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  return a === b || (!!a && !!b && a.trackId === b.trackId && a.stepId === b.stepId);
}

export function inFrame(frame: Frame, x: number, y: number): boolean {
  return x >= frame.x && x <= frame.x + frame.width && y >= frame.y && y <= frame.y + frame.height;
}

/** The step whose horizontal span holds `contentX`, an x in the lane's scrolled content. */
export function stepAt(steps: Record<string, { x: number; width: number }>, contentX: number): string | null {
  for (const [id, c] of Object.entries(steps)) {
    if (contentX >= c.x && contentX <= c.x + c.width) return id;
  }
  return null;
}

export const DropZonesContext = createContext<DropZones | null>(null);

/** The board's drop zones, or the caller's own when it's rendered outside a board (one lane on its own). */
export function useDropZones(): DropZones {
  const shared = useContext(DropZonesContext);
  const own = useMemo(createDropZones, []);
  return shared ?? own;
}

/** The step of this track a drag is over, so only lanes whose highlight changes re-render. */
export function useHoveredStep(zones: DropZones, trackId: string): string | null {
  return useSyncExternalStore(zones.subscribe, () => {
    const target = zones.hovered();
    return target?.trackId === trackId ? target.stepId : null;
  });
}
