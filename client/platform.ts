import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "./hooks.ts";
import { noteCompactLayout } from "./host.ts";
import { desktopHost, hasDom } from "./web.ts";

/** What this client can do with files and keys. Only the layout and editing chrome differ by it. */
export interface Caps {
  /** react-native-web with a DOM: the desktop app or a browser. */
  web: boolean;
  /** Narrow layout: docs open as a full-screen page, editing gets large buttons. */
  compact: boolean;
  /** Paste or drop files into the editor. */
  canPasteDrop: boolean;
  /** "Attach file…" with the OS file picker. */
  canPickFiles: boolean;
  /**
   * Open an attachment with the OS default app. That runs on the daemon's machine, so it's only
   * offered in the desktop app connected to its own local daemon.
   */
  canOpenFiles: boolean;
  /** Play video attachments inline. Only react-native-web has a `<video>`; the phone shows a chip. */
  canPlayVideo: boolean;
}

/**
 * The desktop app knows its local daemon's server id (`desktop_daemon_status`, the same call
 * Paseo's own host settings use); the plugin's `host.id` is the server id it's connected to.
 * If the call fails, fall back to "it's the desktop app, so probably local".
 */
export function useCaps(layout: PluginHostProps["layout"], host: PluginHostProps["host"]): Caps {
  const web = layout.platform === "web" && hasDom();
  const desktop = web ? desktopHost() : null;
  const local = useQuery({
    queryKey: queryKeys.localHost(host.id),
    queryFn: async () => {
      const status = (await desktop!.invoke!("desktop_daemon_status")) as { serverId?: unknown } | null;
      return String(status?.serverId ?? "").trim() === host.id;
    },
    enabled: !!desktop?.invoke,
    staleTime: Infinity,
    retry: false,
  });
  noteCompactLayout(layout.compact);
  const isLocal = !!desktop && (desktop.invoke ? (local.isError ? true : local.data === true) : true);
  return { web, compact: layout.compact, canPasteDrop: web, canPickFiles: web, canOpenFiles: web && isLocal, canPlayVideo: web };
}
