// Menus and dialogs (CONTEXT.md, decision 78): the behaviour they share, on React Native's `Modal`. Callers keep
// their own items and layout.
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Modal, Pressable, ScrollView, Text, View, useWindowDimensions } from "react-native";
import { SPACE, TYPE } from "./ui.tsx";
import { activeElement, clickElement, closeOnBack, focusElement, hasDom, menuItems, onDocumentKeyDown } from "./web.ts";

export type Rect = { x: number; y: number; width: number; height: number };

export const ITEM_HEIGHT = 32;

const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;

/**
 * A menu (CONTEXT.md): a transparent `Modal` anchored to what opened it, so no scroll view clips it. A press outside
 * only closes it (it's used up, as in a native menu), and so do Escape, Tab, Android's back, and over a Dialog the
 * browser's and the mouse's back button. Focus goes to its first
 * enabled item when it opens and whenever `page` changes, the arrow keys, Home and End move through the enabled items,
 * and Space picks one as Enter does. On close the `Modal` puts focus back on the trigger, or nowhere if it's gone.
 * `anchor` is the trigger's rect in window coordinates, or a ref to measure it by. Render it only while it's open.
 */
export function Menu({
  theme,
  label,
  anchor,
  align = "start",
  width,
  maxHeight,
  page,
  above = false,
  bare = false,
  focusItems = true,
  onClose,
  children,
}: {
  theme: PluginTheme;
  /** Off: focus stays where the content puts it (the Insert menu's search field) instead of going to the first item. */
  focusItems?: boolean;
  /** The menu's accessible name. */
  label: string;
  anchor: Rect | RefObject<View | null>;
  /** Left edges aligned, or right edges. */
  align?: "start" | "end";
  /** "anchor": as wide as the anchor, and at least 200. Without one, at least 200 and as wide as its items. */
  width?: number | "anchor";
  maxHeight?: number;
  /** A change moves focus to the first enabled item, as when the menu opened. */
  page?: string;
  /** Above the anchor whenever it fits there, rather than below (the reader's File menu, at the reader's foot). */
  above?: boolean;
  /** No panel: the content draws its own (More's Delete confirm strip). */
  bare?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { colors } = theme;
  const win = useWindowDimensions();
  const content = useRef<View>(null);
  const [measured, setMeasured] = useState<Rect | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const height = size?.height ?? null;
  const ref = "current" in anchor ? anchor : null;
  useEffect(() => {
    ref?.current?.measureInWindow((x, y, w, h) => setMeasured({ x, y, width: w, height: h }));
  }, [ref, win.width, win.height]);
  const at = ref ? measured : (anchor as Rect);
  // A tick later: the Modal has noted the trigger to give focus back to by then, and a Dialog under this menu has let
  // go of focus (react-native-web hands the top of its modal stack over in a state update).
  useEffect(() => {
    if (!focusItems) return;
    const timer = setTimeout(() => focusElement(menuItems(content.current)[0]), 0);
    return () => clearTimeout(timer);
  }, [page]);
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => closeOnBack(() => latest.current(), { onlyOver: true }), []);
  // A rect can't be measured again, so a resize closes the menu, as it does a native context menu.
  const openedIn = useRef(win);
  useEffect(() => {
    if (!ref && (win.width !== openedIn.current.width || win.height !== openedIn.current.height)) latest.current();
  }, [ref, win.width, win.height]);
  useEscapeLayer(onClose);

  const onKeyDown = (event: { key: string; preventDefault(): void }) => {
    const items = menuItems(content.current);
    const current = items.indexOf(activeElement());
    // Only from an item: More's Delete confirm strip, shown in the menu, keeps Tab for its own buttons.
    if (event.key === "Tab" && current >= 0) {
      event.preventDefault();
      onClose();
    } else if (event.key === " ") {
      // react-native-web's Pressable presses on Space only for a button.
      event.preventDefault();
      if (current >= 0) clickElement(items[current]);
    } else {
      const next = nextMenuItem(current, items.length, event.key);
      if (next === null) return;
      event.preventDefault();
      focusElement(items[next]);
    }
  };

  // Capped to the larger side of the anchor, so menuPlacement always finds room and a long list scrolls instead of running off the window.
  const room = (at ? Math.max(win.height - at.y - at.height, at.y) : win.height) - 2 * SPACE.sm;
  const cap = Math.max(ITEM_HEIGHT, Math.min(maxHeight ?? room, room));
  const wide = width === "anchor" ? (at ? Math.max(200, at.width) : 200) : width;
  const horizontal = !at ? { left: 0 } : align === "end" ? { right: Math.max(SPACE.sm, win.width - (at.x + at.width)) } : { left: Math.max(SPACE.sm, Math.min(at.x, win.width - (size?.width ?? 0) - SPACE.sm)) };
  const vertical = !at || height === null ? { top: 0 } : above && height <= at.y - SPACE.sm ? { bottom: win.height - at.y + SPACE.sm } : menuPlacement(at, win, height);
  const panel = bare
    ? null
    : {
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 8,
        paddingVertical: SPACE.xs,
        shadowColor: "#000",
        shadowOpacity: 0.3,
        shadowRadius: 16,
        shadowOffset: { width: 0, height: 6 },
        elevation: 8,
      };
  return (
    <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={backOnly(onClose)}>
      {/* Before the backdrop, so the Modal's own first focus can't land on the backdrop; above it by zIndex. Hidden until it's placed. */}
      <View
        ref={content}
        role="menu"
        aria-label={label}
        {...({ onKeyDown } as object)}
        onLayout={(e) => setSize({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
        style={[{ position: "absolute", zIndex: 1, opacity: at && height !== null ? 1 : 0 }, horizontal, vertical, wide ? { width: wide } : { minWidth: 200 }, { maxHeight: cap }, panel]}
      >
        <ScrollView>{children}</ScrollView>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel="Close menu" focusable={false} onPress={onClose} style={FILL} />
    </Modal>
  );
}

/**
 * A dialog (CONTEXT.md): a transparent `Modal` that holds focus, hides what's behind it from assistive technology, and
 * closes on Escape, Android's back, and the browser's and the mouse's back button. On the web the `Modal`'s own layer
 * is the dialog, named `label`, and focus goes to the first thing in it. The caller draws its backdrop and layout, its
 * content before its backdrop so that first focus lands in the content. Render it only while it's open.
 */
export function Dialog({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => closeOnBack(() => latest.current()), []);
  useEscapeLayer(onClose);
  return (
    <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={backOnly(onClose)} {...({ "aria-label": label } as object)}>
      {children}
    </Modal>
  );
}

/** The menus and dialogs open now, oldest first. */
const layers: { close: () => void }[] = [];
let offEscape: (() => void) | null = null;

/**
 * Escape closes only the top layer. One listener serves every layer: with one per layer (react-native-web's own, on
 * keyup), the browser flushed the top layer's close between two listeners, the layer under it became the top, and
 * the same Escape closed it too. Escape's keydown is kept from the host while a layer is open.
 */
function useEscapeLayer(onClose: () => void) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    const layer = { close: () => latest.current() };
    layers.push(layer);
    offEscape ??= onDocumentKeyDown((event) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      event.preventDefault();
      layers[layers.length - 1]?.close();
    });
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (layers.length > 0) return;
      offEscape?.();
      offEscape = null;
    };
  }, []);
}

/** On the web Escape goes through `useEscapeLayer`, so the Modal's own Escape is off; elsewhere this is Android's back. */
const backOnly = (onClose: () => void) => (hasDom() ? undefined : onClose);

/** Where focus goes from item `current` (-1 for none) of `count` on `key`: the arrows wrap, Home and End jump; null for any other key. */
export function nextMenuItem(current: number, count: number, key: string): number | null {
  if (count === 0) return null;
  if (key === "ArrowDown") return (current + 1) % count;
  if (key === "ArrowUp") return current <= 0 ? count - 1 : current - 1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/**
 * Where a menu `height` px tall goes, in `bounds`: under its anchor when it fits there, else above
 * it when it fits there, else on whichever side has more room.
 */
export function menuPlacement(anchor: Rect, bounds: { width: number; height: number }, height: number): { top: number } | { bottom: number } {
  // Between the button and its menu; read here, not at load, since ui.tsx and this module import each other.
  const ANCHOR_GAP = SPACE.xs;
  const below = anchor.y + anchor.height + ANCHOR_GAP;
  const roomBelow = bounds.height - below;
  const roomAbove = anchor.y - ANCHOR_GAP;
  const above = { bottom: bounds.height - anchor.y + ANCHOR_GAP };
  if (height <= roomBelow) return { top: below };
  if (height <= roomAbove) return above;
  return roomBelow >= roomAbove ? { top: below } : above;
}

export function MenuItem({
  theme,
  icon,
  label,
  onPress,
  disabled = false,
  submenu = false,
  checked = false,
  muted = false,
  danger = false,
  toggle,
}: {
  theme: PluginTheme;
  icon?: string;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** Opens another page of the menu: a chevron on the right. */
  submenu?: boolean;
  /** The current choice: a check on the right. */
  checked?: boolean;
  muted?: boolean;
  /** Destroys something (Delete task…): danger text. */
  danger?: boolean;
  /** A checkbox item: on or off. */
  toggle?: boolean;
}) {
  const { colors } = theme;
  return (
    <Pressable
      role={toggle === undefined ? "menuitem" : ("menuitemcheckbox" as "menuitem")}
      aria-checked={toggle}
      accessibilityLabel={label}
      aria-disabled={disabled}
      disabled={disabled}
      onPress={onPress}
      // react-native-web reports hover too; React Native's types don't know it.
      style={(state) => {
        const { pressed, hovered } = state as typeof state & { hovered?: boolean };
        return {
          flexDirection: "row",
          alignItems: "center",
          gap: SPACE.md,
          minHeight: ITEM_HEIGHT,
          marginHorizontal: SPACE.xs,
          paddingHorizontal: SPACE.sm,
          borderRadius: 4,
          backgroundColor: !disabled && (hovered || pressed) ? colors.surface2 : "transparent",
          opacity: disabled && !checked ? 0.45 : 1,
        };
      }}
    >
      <View style={{ width: 16, alignItems: "center" }}>{icon ? <Icon name={icon} size={15} color={danger ? colors.statusDanger : toggle ? colors.accent : colors.foregroundMuted} /> : null}</View>
      <Text style={{ flex: 1, color: danger ? colors.statusDanger : muted ? colors.foregroundMuted : colors.foreground, fontSize: TYPE.row }} numberOfLines={1}>
        {label}
      </Text>
      {submenu ? <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} /> : null}
      {checked ? <Icon name="Check" size={14} color={colors.accent} /> : null}
    </Pressable>
  );
}

/**
 * A `Dialog` drawn as a panel over a dimmed window, centred, or under `anchor` like a menu (Track settings). A menu
 * can't hold text fields, since Space picks its items, so a small form opened from a button is one of these. A press
 * on the dim closes it.
 */
export function DialogPanel({
  theme,
  label,
  anchor,
  width = 480,
  onClose,
  children,
}: {
  theme: PluginTheme;
  label: string;
  anchor?: RefObject<View | null>;
  width?: number;
  onClose: () => void;
  children: ReactNode;
}) {
  const { colors } = theme;
  const win = useWindowDimensions();
  const [at, setAt] = useState<Rect | null>(null);
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    anchor?.current?.measureInWindow((x, y, w, h) => setAt({ x, y, width: w, height: h }));
  }, [anchor, win.width, win.height]);
  const placed = anchor
    ? [
        { position: "absolute" as const, opacity: at && height !== null ? 1 : 0 },
        at ? { left: Math.max(SPACE.sm, Math.min(at.x, win.width - width - SPACE.sm)) } : { left: 0 },
        at && height !== null ? menuPlacement(at, win, height) : { top: 0 },
      ]
    : [{ alignSelf: "center" as const, marginTop: "10%" as const }];
  return (
    <Dialog label={label} onClose={onClose}>
      <View style={{ flex: 1 }}>
        {/* Before the backdrop, so focus moves into the panel; above it by zIndex. */}
        <View
          onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
          style={[
            { zIndex: 1, width, maxWidth: "100%", maxHeight: "85%", padding: SPACE.lg, gap: SPACE.md, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 },
            { shadowColor: "#000", shadowOpacity: 0.3, shadowRadius: 16, shadowOffset: { width: 0, height: 6 }, elevation: 8 },
            ...placed,
          ]}
        >
          {children}
        </View>
        <Pressable style={[FILL, { backgroundColor: anchor ? "transparent" : "rgba(0,0,0,0.5)" }]} onPress={onClose} accessibilityLabel="Close" focusable={false} />
      </View>
    </Dialog>
  );
}
