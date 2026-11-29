import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { LayoutChangeEvent, View } from "react-native";
import { sizeOf } from "./web.ts";

const remembered = new Map<string, unknown>();

/**
 * State that outlives its component: a view mounted again (the board, back from a task's doc screen) starts from
 * what it last measured instead of 0, so its first frame already has its layout rather than jumping into it.
 * Kept for as long as the client bundle lives, like the pane's share.
 */
export function useRemembered<T>(key: string | null, initial: T): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => (key !== null && remembered.has(key) ? (remembered.get(key) as T) : initial));
  useEffect(() => {
    if (key !== null) remembered.set(key, value);
  }, [key, value]);
  return [value, setValue];
}

/**
 * A view's width, for layouts computed from it. It's read before paint on the web (onLayout reports a frame late,
 * so the view would show once at its old width), a hidden view's 0 is ignored so it comes back at the width it had,
 * and with a `key` it's remembered (see `useRemembered`): a view built while hidden starts from it. A view that
 * shows up in several places at different widths passes `null`. `ref` is the view's own ref when it already has one.
 */
export function useWidth(key: string | null, ref?: RefObject<View | null>): { width: number; ref: RefObject<View | null>; onLayout: (e: LayoutChangeEvent) => void } {
  const [width, setWidth] = useRemembered(key, 0);
  const own = useRef<View>(null);
  const view = ref ?? own;
  const take = (next: number) => {
    if (next > 0) setWidth(next);
  };
  // After every render, not on deps: a size can change with any render (a pane opening beside the board). Reading it
  // forces a layout, but the commit's layout effects run back to back with no DOM writes between, so the browser lays
  // out once for all of them, as it would before paint anyway. An unchanged width doesn't re-render.
  useLayoutEffect(() => take(sizeOf(view.current)?.width ?? 0));
  return { width, ref: view, onLayout: (e) => take(e.nativeEvent.layout.width) };
}

/** Tests start each render from nothing remembered. */
export function forgetRemembered() {
  remembered.clear();
}
