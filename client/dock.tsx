import { createContext, useContext, useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { View } from "react-native";
import { SPACE } from "./ui.tsx";

/**
 * The phone dock (decision 62): on a compact Task panel the decision's buttons sit below the scrolling
 * page. `Docked` publishes its children to the nearest DockScope, whose DockOutlet renders them; outside
 * a scope they render in place. The outlet is a sibling of the scroll content, not an ancestor of what
 * publishes, so publishing never re-renders the publisher. No DOM portal, so it works on native too.
 */
interface DockStore {
  get(): ReactNode;
  set(owner: string, node: ReactNode): void;
  clear(owner: string): void;
  subscribe(listener: () => void): () => void;
}

function createDockStore(): DockStore {
  // The newest publisher wins: a form opened inside the decision replaces the decision's own buttons.
  const entries = new Map<string, ReactNode>();
  let shown: ReactNode = null;
  const listeners = new Set<() => void>();
  const changed = () => {
    const all = [...entries.values()];
    shown = all[all.length - 1] ?? null;
    listeners.forEach((l) => l());
  };
  return {
    get: () => shown,
    set(owner, node) {
      // An update keeps its place: the newest to mount wins, not the newest to render.
      entries.set(owner, node);
      changed();
    },
    clear(owner) {
      if (entries.delete(owner)) changed();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const Dock = createContext<DockStore | null>(null);

export function DockScope({ children }: { children: ReactNode }) {
  const [store] = useState(createDockStore);
  return <Dock.Provider value={store}>{children}</Dock.Provider>;
}

/** Where docked buttons show: nothing when nothing is published, so a state without a decision has no dock. */
export function DockOutlet({ background, borderColor }: { background: string; borderColor: string }) {
  const store = useContext(Dock);
  const node = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.get ?? nothing);
  if (!node) return null;
  return (
    <View testID="dock" style={{ padding: SPACE.md, gap: SPACE.sm, backgroundColor: background, borderTopWidth: 1, borderTopColor: borderColor }}>
      {node}
    </View>
  );
}

const noSubscribe = () => () => undefined;
const nothing = () => null;

/** Buttons that dock on a phone panel. Published on every render, so a pending label stays current. */
export function Docked({ children }: { children: ReactNode }) {
  const store = useContext(Dock);
  const owner = useId();
  useEffect(() => {
    store?.set(owner, children);
  });
  useEffect(() => () => store?.clear(owner), [store, owner]);
  return store ? null : <>{children}</>;
}
