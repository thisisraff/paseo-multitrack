import type { PluginClientContext, PluginOpenScreenInput, PluginScreenParams, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { boardView } from "./board-state.ts";
import { MULTITRACK_ICON } from "./icon.ts";
import { currentPath } from "./web.ts";

export type Navigation = NonNullable<PluginSurfaceProps["navigation"]>;

/**
 * `openPanel` and `openSurface` live on the client context, not on surface or panel props,
 * so `contribute()` hands us the context here.
 */
let host: PluginClientContext | null = null;

export function setHost(client: PluginClientContext): () => void {
  host = client;
  return () => {
    if (host === client) host = null;
  };
}

/** Off: sessions open in Paseo's view without our panel (the spike's fallback, decision 22). */
const OPEN_TASK_PANEL = true;
/**
 * A just-started agent reaches the app's state a moment after the RPC returns; retry until then.
 * Opening a panel also navigates to its workspace, and the plugin can't tell whether the user has
 * moved on in the meantime, so the window stays short (1 s) and any newer navigation of ours cancels it.
 */
const PANEL_RETRY_MS = 200;
const PANEL_RETRIES = 5;
/** Bumped by every navigation the plugin starts; a pending retry gives up once it's stale. */
let generation = 0;

/**
 * Open an agent in Paseo's own session view with the Task panel in the explorer sidebar beside it.
 * The panel goes first: Paseo puts it in the explorer pane without moving focus, and the agent
 * then opens in the main pane. The other order lets the panel's route replace a pending
 * "open this agent" route on a cold workspace. On compact layouts the sidebar would cover the
 * chat, so only the agent opens; the panel stays one tap away in Paseo's panel list.
 */
export function openTaskSession(
  navigation: Navigation,
  { workspaceId, agentId }: { workspaceId: string; agentId: string },
  { compact }: { compact: boolean },
) {
  const mine = ++generation;
  const withPanel = OPEN_TASK_PANEL && !compact && host !== null;
  const opened = withPanel && tryOpenPanel(workspaceId);
  navigation.openAgent({ agentId });
  if (withPanel && !opened) retryOpenPanel(mine, workspaceId, PANEL_RETRIES, () => navigation.openAgent({ agentId }));
}

/** `output`: a script step run's whole saved output (FEAT-390). */
export type DocTab = "definition" | "report" | "output";

/** The track editor to open on the Tasks page (decision 41): the track to show, if any. */
export interface TracksRequest {
  trackId: string | null;
}

let tracksRequest: TracksRequest | null = null;

/**
 * Opens the track editor on the Tasks page from the command center. `openSurface` takes no
 * parameters (SDK 0.10.3), so the board it opens picks the request up as it mounts. Paseo's router
 * pushes a new Tasks page every time and keeps the old one mounted below, so a board that's
 * already open must not take it: it would open the editor out of sight.
 */
export function openTracksEditor(trackId?: string) {
  tracksRequest = { trackId: trackId ?? null };
  generation++;
  host?.openSurface("board");
}

/** The pending request, handed over once. */
export function takeTracksRequest(): TracksRequest | null {
  const request = tracksRequest;
  tracksRequest = null;
  return request;
}

let tracksCommand: (() => void) | null = null;

/**
 * The command center's "Edit tracks". The SDK can't hide an item by layout, so the board adds it
 * on wide layouts and removes it on compact ones, where the editor isn't offered (decision 41).
 */
export function showTracksCommand(visible: boolean) {
  if (visible && !tracksCommand && host) {
    tracksCommand = host.addCommandCenterItem({
      id: "edit-tracks",
      title: "Edit tracks",
      icon: MULTITRACK_ICON,
      keywords: ["tracks", "steps", "prompts", "workflow"],
      context: "global",
      onSelect: () => openTracksEditor(),
    });
  } else if (!visible && tracksCommand) {
    tracksCommand();
    tracksCommand = null;
  }
}

/**
 * Whether the app last showed one of our views in its compact layout. The composer chip's press gets no
 * layout, so the views note it as they render (`useCaps`); before any has, the native app counts as a phone.
 */
let compactLayout = Platform.OS !== "web";

export function noteCompactLayout(compact: boolean) {
  compactLayout = compact;
}

/**
 * The composer's task chip (decision 22): the session is already open, so only the Task panel opens
 * beside it. On compact layouts that panel would be an overlay over the chat, so the task's screen opens on top.
 */
export function openTaskOf({ workspaceId, agentId, taskId, key }: { workspaceId: string; agentId: string; taskId: string; key: string }) {
  if (compactLayout) return openTaskScreen({ id: taskId, key });
  generation++;
  if (tryOpenPanel(workspaceId)) return;
  boardView.set({ task: taskId });
  host?.openSurface("board");
}

/** What a task screen opens with. The key comes from the opener, so the title shows at once. */
export interface TaskScreenTarget {
  id: string;
  key?: string;
  /** Create and start created the task but its first step didn't start: why. */
  startError?: string;
  /** Opens the doc screen: the full doc at this tab, `edit` straight into the Definition editor. */
  doc?: { tab: DocTab; edit?: boolean };
  /** The workspace it was opened from (and the session, when known), so the pane on the doc screen still knows them. */
  from?: { workspaceId: string; agentId?: string };
}

export function taskScreen({ id, key, startError, doc, from }: TaskScreenTarget): PluginOpenScreenInput {
  return {
    screenId: "task",
    params: {
      taskId: id,
      ...(key ? { key } : null),
      ...(startError ? { startError } : null),
      ...(doc ? { doc: doc.tab, ...(doc.edit ? { edit: "1" } : null) } : null),
      ...(from ? { workspaceId: from.workspaceId, ...(from.agentId ? { agentId: from.agentId } : null) } : null),
    },
  };
}

/** A task screen's doc and session, read back from its params. They come from the URL, so anything odd falls back. */
export function readTaskScreen(params: PluginScreenParams): { doc: { tab: DocTab; edit: boolean } | null; from: { workspaceId: string; agentId?: string } | null } {
  const { doc, edit, workspaceId, agentId } = params;
  return {
    doc: doc ? { tab: doc === "report" || doc === "output" ? doc : "definition", edit: edit === "1" } : null,
    from: workspaceId ? { workspaceId, ...(agentId ? { agentId } : null) } : null,
  };
}

/** The title of Paseo's top row on a task screen. */
export function taskScreenTitle(params: PluginScreenParams): string {
  return params.key || "Task";
}

/** A task as its own screen, on compact layouts (decision 70). Paseo pushes one every time, so back returns to where this was opened. */
export function openTaskScreen(target: TaskScreenTarget) {
  generation++;
  host?.openScreen(taskScreen(target));
}

/** Our settings screen. `openSettings` takes no section, so it opens at the top. */
export function openTrackerSettings() {
  host?.openSettings("sessions");
}

/** Back to the Tasks page. */
export function openBoard() {
  generation++;
  host?.openSurface("board");
}

/**
 * Whether the app shows this workspace's page, read from Paseo's route (`…/workspace/<id>`), since the SDK
 * doesn't tell plugins where the user is. Null where it can't tell (native). A changed route shape reads as
 * "not here", so nothing moves.
 */
export function onWorkspacePage(workspaceId: string): boolean | null {
  const path = currentPath();
  if (path === null) return null;
  const at = `/workspace/${workspaceId}`;
  return path.endsWith(at) || path.includes(`${at}/`);
}

/**
 * The Tasks page, with the task open beside the board if one is given, from the sidebar. Its props
 * carry `openScreen`, which opens the board on the sidebar's own host.
 */
export function openBoardFromSidebar(openScreen: (input: PluginOpenScreenInput) => void, taskId?: string) {
  if (taskId) boardView.set({ task: taskId });
  generation++;
  openScreen({ screenId: "board" });
}

/** A task's screen from the sidebar's list, on the sidebar's own host. */
export function openTaskScreenFromSidebar(openScreen: (input: PluginOpenScreenInput) => void, target: TaskScreenTarget) {
  generation++;
  openScreen(taskScreen(target));
}

export function canOpenBoard() {
  return host !== null;
}

/** Throws in Paseo while the app doesn't know the workspace yet. */
function tryOpenPanel(workspaceId: string): boolean {
  try {
    host?.openPanel("task", { workspaceId, location: "explorer" });
    return true;
  } catch {
    return false;
  }
}

/**
 * The late panel's route would leave the main pane where it was, so `onOpened` re-opens the
 * agent. Both happen within the short window, before the user is likely to have moved on.
 */
function retryOpenPanel(mine: number, workspaceId: string, left: number, onOpened: () => void) {
  if (left === 0) return;
  setTimeout(() => {
    if (mine !== generation) return;
    if (tryOpenPanel(workspaceId)) onOpened();
    else retryOpenPanel(mine, workspaceId, left - 1, onOpened);
  }, PANEL_RETRY_MS);
}
