// DOM access for react-native-web. Plugin views run in the app's own JS realm, so `document` and
// `window` exist on web; everything here is a no-op elsewhere. The project's TypeScript has no DOM
// lib, so the few DOM shapes used are declared here.

import { createElement, type ReactElement } from "react";

export interface WebFile {
  name: string;
  size: number;
  type: string;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

interface DomEvent {
  preventDefault(): void;
  stopPropagation(): void;
}

export interface DomKeyEvent extends DomEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}

interface DomTransfer {
  files?: ArrayLike<WebFile>;
  types?: ArrayLike<string>;
}

/** A textarea (react-native-web's multiline TextInput renders one, and its ref is the element). */
export interface DomTextArea {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  setSelectionRange(start: number, end: number): void;
  focus(): void;
  addEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
  contains?(node: unknown): boolean;
  scrollHeight?: number;
  style?: { height: string };
}

interface DomDocument {
  createElement(tag: string): {
    type: string;
    multiple: boolean;
    style: { display: string };
    files: ArrayLike<WebFile> | null;
    click(): void;
    remove(): void;
    addEventListener(type: string, listener: () => void): void;
  };
  body: { appendChild(node: unknown): void };
  activeElement: unknown;
  addEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: never) => void, capture?: boolean): void;
}

function doc(): DomDocument | null {
  return typeof document === "undefined" ? null : (document as unknown as DomDocument);
}

declare const document: unknown;

export function hasDom(): boolean {
  return doc() !== null;
}

declare const location: unknown;

/** The app's current route, or null off the web, where there's no URL to read. */
export function currentPath(): string | null {
  return hasDom() && typeof location !== "undefined" ? (location as { pathname: string }).pathname : null;
}

/** Props that open `open` on a right-click, which react-native-web passes on to the element. Nothing off the web. */
export function onRightClick(open: (() => void) | undefined): object {
  if (!open || !hasDom()) return {};
  return {
    onContextMenu: (event: DomEvent) => {
      event.preventDefault();
      open();
    },
  };
}

/** Paseo's Electron bridge (`window.paseoDesktop`), when running in the desktop app. */
export function desktopHost(): { invoke?: (command: string, args?: unknown) => Promise<unknown> } | null {
  const host = (globalThis as { paseoDesktop?: unknown }).paseoDesktop;
  return host && typeof host === "object" ? (host as { invoke?: (command: string, args?: unknown) => Promise<unknown> }) : null;
}

/** The height a textarea needs to show all of its text without scrolling (border-box). */
export function fitHeight(area: DomTextArea): number | null {
  if (!area.style || area.scrollHeight === undefined) return null;
  const prev = area.style.height;
  area.style.height = "0px";
  const needed = area.scrollHeight;
  area.style.height = prev;
  return needed + 2; // scrollHeight leaves out the 1px border on each side
}

/**
 * How tall `area` can get before its scrolling ancestor would have to scroll: the ancestor's visible
 * height less everything else in its content. Null off the web or outside a scroll view.
 */
export function roomInScroller(area: unknown): number | null {
  type Box = { parentElement?: Box | null; firstElementChild?: Box | null; offsetHeight?: number; clientHeight?: number };
  const styleOf = (globalThis as { getComputedStyle?: (el: unknown) => { overflowY: string } }).getComputedStyle;
  const node = area as Box | null;
  if (!styleOf || typeof node?.offsetHeight !== "number") return null;
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (!/(auto|scroll)/.test(styleOf(el).overflowY)) continue;
    const content = el.firstElementChild?.offsetHeight;
    return typeof content === "number" && typeof el.clientHeight === "number" ? el.clientHeight - (content - node.offsetHeight) : null;
  }
  return null;
}

/** The DOM element behind a react-native-web ref, if it is one. */
export function asTextArea(ref: unknown): DomTextArea | null {
  const node = ref as Partial<DomTextArea> | null;
  return node && typeof node.addEventListener === "function" && typeof node.setSelectionRange === "function" ? (node as DomTextArea) : null;
}

/** The laid-out size of the DOM element behind a react-native-web ref, read before paint; null off the web. */
export function sizeOf(ref: unknown): { width: number; height: number } | null {
  const node = ref as { offsetWidth?: unknown; offsetHeight?: unknown } | null;
  return node && typeof node.offsetWidth === "number" && typeof node.offsetHeight === "number" ? { width: node.offsetWidth, height: node.offsetHeight } : null;
}

/** A react-native-web scroll view's visible and scrollable size, read before paint; null off the web. */
export function scrollSize(ref: unknown): { width: number; height: number; scrollWidth: number; scrollHeight: number } | null {
  const view = ref as { getScrollableNode?: () => unknown } | null;
  const node = (typeof view?.getScrollableNode === "function" ? view.getScrollableNode() : view) as Record<string, unknown> | null;
  if (!node || typeof node.scrollHeight !== "number") return null;
  return { width: node.clientWidth as number, height: node.clientHeight as number, scrollWidth: node.scrollWidth as number, scrollHeight: node.scrollHeight };
}

export function asElement(ref: unknown): Pick<DomTextArea, "addEventListener" | "removeEventListener" | "contains"> | null {
  const node = ref as Partial<DomTextArea> | null;
  return node && typeof node.addEventListener === "function" ? (node as DomTextArea) : null;
}

/** Opens the OS file picker. Resolves with nothing if it's cancelled (or unavailable). */
export function pickFiles(): Promise<WebFile[]> {
  const d = doc();
  if (!d) return Promise.resolve([]);
  return new Promise((done) => {
    const input = d.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.style.display = "none";
    d.body.appendChild(input);
    const finish = () => {
      done(Array.from(input.files ?? []));
      input.remove();
    };
    input.addEventListener("change", finish);
    input.addEventListener("cancel", finish);
    input.click();
  });
}

/**
 * Paste and drop of files onto `node`. Text pastes and drops are left to the textarea. Returns
 * a cleanup function.
 */
export function listenForFiles(node: Pick<DomTextArea, "addEventListener" | "removeEventListener">, onFiles: (files: WebFile[]) => void): () => void {
  const filesOf = (transfer: DomTransfer | null | undefined) => Array.from(transfer?.files ?? []);
  const hasFiles = (transfer: DomTransfer | null | undefined) => Array.from(transfer?.types ?? []).includes("Files");
  const onPaste = (event: DomEvent & { clipboardData?: DomTransfer }) => {
    const files = filesOf(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    onFiles(files);
  };
  const onDragOver = (event: DomEvent & { dataTransfer?: DomTransfer }) => {
    if (hasFiles(event.dataTransfer)) event.preventDefault();
  };
  const onDrop = (event: DomEvent & { dataTransfer?: DomTransfer }) => {
    const files = filesOf(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    onFiles(files);
  };
  node.addEventListener("paste", onPaste as (e: never) => void);
  node.addEventListener("dragover", onDragOver as (e: never) => void);
  node.addEventListener("drop", onDrop as (e: never) => void);
  return () => {
    node.removeEventListener("paste", onPaste as (e: never) => void);
    node.removeEventListener("dragover", onDragOver as (e: never) => void);
    node.removeEventListener("drop", onDrop as (e: never) => void);
  };
}

/** A keydown listener on the whole document, in the capture phase so it runs before the app's own. */
export function onDocumentKeyDown(listener: (event: DomKeyEvent) => void): () => void {
  const d = doc();
  if (!d) return () => undefined;
  d.addEventListener("keydown", listener as (e: never) => void, true);
  return () => d.removeEventListener("keydown", listener as (e: never) => void, true);
}

declare const window: unknown;

/**
 * Web: while `block()` holds, closing or reloading the window asks first (the browser's own "Leave site?"). Returns a
 * cleanup. The page's host navigation isn't covered: the plugin SDK gives no hook for it.
 */
export function onBeforeUnload(block: () => boolean): () => void {
  const w = typeof window === "undefined" ? null : (window as { addEventListener(t: string, l: (e: never) => void): void; removeEventListener(t: string, l: (e: never) => void): void });
  if (!w) return () => undefined;
  const listener = (event: { preventDefault(): void; returnValue: unknown }) => {
    if (!block()) return;
    event.preventDefault();
    // Older browsers ask only when returnValue is set.
    event.returnValue = "";
  };
  w.addEventListener("beforeunload", listener as (e: never) => void);
  return () => w.removeEventListener("beforeunload", listener as (e: never) => void);
}

interface DomNode {
  parentElement: DomNode | null;
  querySelector(selector: string): { style: { display: string } } | null;
}

/** Paseo 0.10.3's testID on the X in a plugin surface's header; react-native-web renders it as data-testid. */
const HOST_CLOSE = '[data-testid="plugin-surface-close"]';

/**
 * Hides the close button Paseo draws in the header of the surface whose root is `ref` (decision 48).
 * It looks only in the nearest ancestor that holds one, so other plugin pages keep theirs. Returns
 * a cleanup that shows it again.
 */
export function hideHostClose(ref: unknown): () => void {
  const root = ref as Partial<DomNode> | null;
  if (!root || typeof root.querySelector !== "function") return () => undefined;
  for (let node = root.parentElement ?? null; node; node = node.parentElement) {
    const button = node.querySelector(HOST_CLOSE);
    if (!button) continue;
    const shown = button.style.display;
    button.style.display = "none";
    return () => {
      button.style.display = shown;
    };
  }
  return () => undefined;
}

/** Sets the hover text of the element `ref` points to: react-native-web doesn't pass `title` on. Nothing off the web. */
export function setTitle(ref: unknown, title: string): void {
  const node = ref as { setAttribute?: (name: string, value: string) => void } | null;
  if (node && typeof node.setAttribute === "function") node.setAttribute("title", title);
}

/** A menu's items under `container` that can take focus: every menuitem role, the disabled ones left out. */
export function menuItems(container: unknown): unknown[] {
  const node = container as { querySelectorAll?: (selector: string) => ArrayLike<unknown> } | null;
  if (!node || typeof node.querySelectorAll !== "function") return [];
  return Array.from(node.querySelectorAll('[role^="menuitem"]:not([aria-disabled="true"])'));
}

export function focusElement(element: unknown): void {
  (element as { focus?: () => void } | null)?.focus?.();
}

export function clickElement(element: unknown): void {
  (element as { click?: () => void } | null)?.click?.();
}

export function activeElement(): unknown {
  return doc()?.activeElement ?? null;
}

/** Whether the user has text selected, so a click that ends a selection isn't taken as a press. */
export function hasTextSelection(): boolean {
  const selection = (doc() as { getSelection?: () => { toString(): string } | null } | null)?.getSelection?.();
  return !!selection && selection.toString() !== "";
}

/** Base64 of raw bytes (btoa works on "binary strings"; build one in slices to stay off the stack limit). */
export function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return (globalThis as unknown as { btoa(s: string): string }).btoa(binary);
}

/** Copies text with the browser's clipboard. Rejects where there is none (native, or an insecure page). */
export async function writeClipboard(text: string): Promise<void> {
  const clipboard = (globalThis as { navigator?: { clipboard?: { writeText(text: string): Promise<void> } } }).navigator?.clipboard;
  if (!clipboard) throw new Error("No clipboard here");
  await clipboard.writeText(text);
}

interface BlobUrls {
  Blob: new (parts: Uint8Array[], options: { type: string }) => unknown;
  URL: { createObjectURL(blob: unknown): string; revokeObjectURL(url: string): void };
  atob(data: string): string;
}

function blobApi(): BlobUrls | null {
  const g = globalThis as unknown as Partial<BlobUrls>;
  return g.Blob && g.URL?.createObjectURL && g.atob ? (g as BlobUrls) : null;
}

/**
 * An object URL for bytes read as base64 chunks (each a whole number of 3-byte groups, as
 * `attachment.read` sends them). A `blob:` URL, not a data URI, so a large video isn't copied
 * into a string. Null where there's no DOM. Release it with `revokeBlobUrl`.
 */
export function blobUrl(base64Chunks: readonly string[], mime: string): string | null {
  const api = blobApi();
  if (!api) return null;
  const parts = base64Chunks.map((chunk) => {
    const binary = api.atob(chunk);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  });
  return api.URL.createObjectURL(new api.Blob(parts, { type: mime }));
}

export function revokeBlobUrl(url: string): void {
  blobApi()?.URL.revokeObjectURL(url);
}

/**
 * A DOM `<video>` with the browser's own controls: the one place the plugin creates one. It renders
 * through react-native-web's react-dom, so it must only be used where `Caps.canPlayVideo` holds.
 */
export function videoElement(props: { src: string; label: string; autoPlay?: boolean }): ReactElement {
  return createElement("video", {
    src: props.src,
    controls: true,
    autoPlay: props.autoPlay,
    playsInline: true,
    "aria-label": props.label,
    style: { width: "100%", maxHeight: 480, borderRadius: 6, backgroundColor: "#000" },
  });
}

interface DomHistory {
  state: unknown;
  pushState(state: unknown, title: string): void;
  replaceState(state: unknown, title: string): void;
  back(): void;
}
type DomWindow = { history?: DomHistory; addEventListener?(type: "popstate", listener: () => void): void; removeEventListener?(type: "popstate", listener: () => void): void };

let backEntries = 0;
/** The overlays holding a history entry now, oldest first. */
const backStack: { marker: string; close: () => void }[] = [];
/** Our own cleanups' `history.back()` calls whose popstate hasn't arrived yet. */
let ownBacks = 0;
let listening = false;
const overlayMarker = (history: DomHistory) => (history.state as { workTrackerOverlay?: string } | null)?.workTrackerOverlay;

/**
 * One popstate listener for every overlay, deciding from our own stack rather than from `history.state`: Paseo's router
 * answers a popstate by replacing the state, so the marker of the entry Back landed on is gone by the time we look.
 */
function onBack(history: DomHistory) {
  const own = ownBacks > 0;
  const top = own ? undefined : backStack.pop();
  if (own) ownBacks--;
  else if (!top) return;
  // Put back the marker of the overlay still open under it, so its cleanup can still tell it's on its own entry.
  const under = backStack[backStack.length - 1];
  if (under && overlayMarker(history) !== under.marker) history.replaceState({ ...(history.state as object | null), workTrackerOverlay: under.marker }, "");
  top?.close();
}

/**
 * While something is open over the page, the browser's and the mouse's back button close it instead of leaving the
 * page: a history entry is added for it, and going back off it closes the newest overlay only. The returned cleanup
 * drops the entry when it was closed another way, unless the app has navigated since, when the entry is left behind
 * (one extra back press). With `onlyOver`, only while another overlay holds an entry: a menu over a dialog takes back
 * first, a menu over the page leaves it alone. Nothing off the web, where the platform's back reaches a `Modal`'s
 * `onRequestClose`.
 */
export function closeOnBack(close: () => void, { onlyOver = false } = {}): () => void {
  const w = globalThis as DomWindow;
  const history = w.history;
  if (!doc() || !history || !w.addEventListener) return () => undefined;
  if (onlyOver && backStack.length === 0) return () => undefined;
  // Kept for good: a cleanup's own back() can land after the last overlay is gone, and must still be skipped.
  if (!listening) {
    w.addEventListener("popstate", () => onBack(history));
    listening = true;
  }
  // The host router keeps its own fields in the state, so they're carried over beside the marker.
  const marker = `wt-${++backEntries}`;
  history.pushState({ ...(history.state as object | null), workTrackerOverlay: marker }, "");
  const entry = { marker, close };
  backStack.push(entry);
  return () => {
    const at = backStack.indexOf(entry);
    // Gone already: Back closed it.
    if (at < 0) return;
    backStack.splice(at, 1);
    if (overlayMarker(history) !== marker) return;
    ownBacks++;
    history.back();
  };
}
