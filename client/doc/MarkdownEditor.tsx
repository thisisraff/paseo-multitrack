import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { refMarkdown } from "../../shared/attachment-refs.ts";
import { fileKind } from "../../shared/file-kind.ts";
import { code, continueListOnEnter, indent, insertAt, insertLink, outdent, toggleLinePrefix, wrap, type Edit, type Selection } from "../../shared/markdown-edit.ts";
import type { AttachmentOwner, AttachmentView } from "../../shared/rpc.ts";
import { Markdown, MONO } from "../markdown/Markdown.tsx";
import type { Caps } from "../platform.ts";
import { useDebouncedValue } from "../hooks.ts";
import { pendingUploads } from "../pending-uploads.ts";
import { type PressState, SPACE, Tab, TYPE, WEIGHT } from "../ui.tsx";
import { useUpload } from "../upload.ts";
import { useWidth } from "../remembered.ts";
import { asTextArea, fitHeight, hasTextSelection, listenForFiles, pickFiles, roomInScroller, sizeOf, type DomKeyEvent, type DomTextArea, type WebFile } from "../web.ts";
import { UploadProgress } from "./AttachmentList.tsx";

/** Wide enough for the source and a live preview side by side. */
const SIDE_BY_SIDE_MIN_WIDTH = 900;

/**
 * The live preview re-renders the whole document, so it waits for a pause in typing. A timer, not
 * `useDeferredValue`: Paseo's host owns the React root, and deferred rendering does nothing under a
 * legacy root (decision 37).
 */
const PREVIEW_DEBOUNCE_MS = 150;

type Op = (text: string, sel: Selection) => Edit;

const OPS: Record<string, { icon: string; hint: string; op: Op }> = {
  heading: { icon: "Heading", hint: "Heading", op: (t, s) => toggleLinePrefix(t, s, "## ") },
  bold: { icon: "Bold", hint: "Bold (⌘B)", op: (t, s) => wrap(t, s, "**") },
  italic: { icon: "Italic", hint: "Italic (⌘I)", op: (t, s) => wrap(t, s, "*") },
  code: { icon: "Code", hint: "Code", op: code },
  list: { icon: "List", hint: "Bulleted list", op: (t, s) => toggleLinePrefix(t, s, "- ") },
  checklist: { icon: "ListChecks", hint: "Checklist", op: (t, s) => toggleLinePrefix(t, s, "- [ ] ") },
  link: { icon: "Link", hint: "Link (⌘K)", op: insertLink },
};

const DESKTOP_TOOLBAR = ["heading", "bold", "italic", "code", "list", "checklist", "link"] as const;
const COMPACT_TOOLBAR = ["checklist", "heading", "bold"] as const;

/**
 * Markdown source editing: a monospace text area with a small toolbar. On web it also takes
 * shortcuts (⌘B, ⌘I, ⌘K, Tab, Enter continues lists) and pasted or dropped files, which are
 * uploaded to `owner` and referenced at the cursor. With `sideBySide`, wide layouts
 * get a live preview beside it.
 * Unless it fills its parent, the text area grows with its text, so long text reads without a
 * scrollbar of its own.
 */
export function MarkdownEditor({
  theme,
  caps,
  value,
  onChange,
  owner,
  files,
  placeholder,
  autoFocus,
  minHeight = 220,
  fill = false,
  label = "Definition (markdown)",
  allowFiles = true,
  insertRef,
  footer,
  keyRef,
  onCaret,
  popup,
  toolbarExtra,
  toolbarTools,
  previewOf,
  previewBody,
  showPreviewRef,
  startInPreview = false,
  fitInView = false,
  sideBySide: allowSideBySide = false,
}: {
  theme: PluginTheme;
  caps: Caps;
  value: string;
  onChange: (text: string) => void;
  owner: AttachmentOwner;
  /** For the preview's attachment references. */
  files: readonly AttachmentView[];
  placeholder?: string;
  autoFocus?: boolean;
  minHeight?: number;
  /** Grow to fill the parent (full-page editing). */
  fill?: boolean;
  /** The text area's accessible name. */
  label?: string;
  /** Off: no file picking, pasting or dropping (a track prompt has no attachments of its own). */
  allowFiles?: boolean;
  /** Set to a function that inserts text at the cursor, for controls outside the editor (the Insert menu). `from` also replaces the text from there to the cursor. */
  insertRef?: MutableRefObject<((text: string, select?: readonly [number, number], from?: number) => void) | null>;
  /** The hint under the field, in place of the default. */
  footer?: ReactNode;
  /** Web: sees each key first, and takes it by returning true ({ completion's arrows, Enter, Tab and Escape). */
  keyRef?: MutableRefObject<((key: string) => boolean) | null>;
  /** The text and the cursor after typing or moving the cursor. */
  onCaret?: (text: string, cursor: number) => void;
  /** Drawn under the character at `at`, over what follows (the { completion list). */
  popup?: { at: number; content: ReactNode } | null;
  /** In the toolbar, just left of Write | Preview (the track prompt's task picker). */
  toolbarExtra?: ReactNode;
  /** In the toolbar, after its last editing button (the track prompt's Insert menu). */
  toolbarTools?: ReactNode;
  /** The markdown Preview renders for the text (a track prompt with its library prompts placed). */
  previewOf?: (text: string) => string;
  /** What Preview shows, in place of the markdown preview. */
  previewBody?: ReactNode;
  /** Set to a function that switches to Preview. */
  showPreviewRef?: MutableRefObject<(() => void) | null>;
  /** Open on the Preview tab rather than Write (the Task panel shows the definition before editing it). */
  startInPreview?: boolean;
  /** Grow with the text only until the surrounding scroll view is full, then scroll inside (web; keeps what's under it, like Save, on screen). */
  fitInView?: boolean;
  /** From 900 px wide, the source and a live preview side by side instead of Write | Preview tabs (track prompts, the expanded New task form; a definition in a panel is read or written, not both at once). */
  sideBySide?: boolean;
}) {
  const { colors } = theme;
  const input = useRef<TextInput | null>(null);
  const selection = useRef<Selection>({ start: value.length, end: value.length });
  const pending = useRef<Selection | null>(null);
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  // Before paint, so a wide editor opens side by side instead of stacked for a frame.
  const { width, ref: box, onLayout } = useWidth(null);
  const [preview, setPreview] = useState(startInPreview);
  if (showPreviewRef) showPreviewRef.current = () => setPreview(true);
  const [contentHeight, setContentHeight] = useState(0);
  const previewBox = useRef<ScrollView | null>(null);
  const [previewMax, setPreviewMax] = useState<number | null>(null);
  const uploads = useUpload(owner);

  /** The current text and selection: from the DOM on web (always fresh), else as last reported. */
  const current = (): { text: string; sel: Selection } => {
    const area = asTextArea(input.current);
    if (area) return { text: area.value, sel: { start: area.selectionStart, end: area.selectionEnd } };
    return { text: latest.current.value, sel: selection.current };
  };

  const select = (sel: Selection) => {
    const area = asTextArea(input.current);
    if (area) {
      area.focus();
      area.setSelectionRange(sel.start, sel.end);
    } else {
      input.current?.focus();
      (input.current as unknown as { setSelection?: (s: number, e: number) => void })?.setSelection?.(sel.start, sel.end);
    }
  };

  const apply = (edit: Edit) => {
    selection.current = edit.selection;
    // Unchanged text doesn't re-render, so a pending selection would wait for the next keystroke
    // and move the cursor back under it.
    if (edit.text === latest.current.value) {
      select(edit.selection);
      return;
    }
    pending.current = edit.selection;
    latest.current.onChange(edit.text);
  };
  const run = (op: Op) => {
    const { text, sel } = current();
    apply(op(text, sel));
  };
  // `select`: the part of the inserted text to leave selected (a name to type over), else the cursor goes after it.
  if (insertRef)
    insertRef.current = (inserted, part, from) =>
      run((text, cursor) => {
        const sel = from === undefined ? cursor : { start: from, end: cursor.end };
        const edit = insertAt(text, sel, inserted);
        return part ? { ...edit, selection: { start: sel.start + part[0], end: sel.start + part[1] } } : edit;
      });

  // After an edit re-renders the text, put the cursor where the edit left it.
  useEffect(() => {
    const sel = pending.current;
    if (!sel) return;
    pending.current = null;
    select(sel);
  }, [value]);

  // Pending until each reference is in the text, not just until the file is stored: Create and
  // Save wait for this, and a reference inserted after them would land in a draft that's gone.
  const attach = async (picked: WebFile[]) => {
    const finish = pendingUploads.start(owner);
    try {
      for (const file of picked) {
        const stored = await uploads.upload(file);
        if (!stored) continue;
        const { text, sel } = current();
        const before = text.slice(0, sel.start);
        const lead = before.length > 0 && !before.endsWith("\n") && !before.endsWith(" ") ? " " : "";
        apply(insertAt(text, sel, lead + refMarkdown(stored.name, fileKind(stored.name, stored.mime).isImage)));
      }
    } finally {
      finish();
    }
  };
  const attachRef = useRef(attach);
  attachRef.current = attach;

  // Web: keys and files straight from the textarea, which react-native-web hands us as the ref.
  // A callback ref, because the text area remounts (Write/Preview, side by side).
  const unwire = useRef<(() => void) | null>(null);
  const latestKey = useRef(keyRef?.current ?? null);
  latestKey.current = keyRef?.current ?? null;
  const caret = () => {
    const { text, sel } = current();
    onCaret?.(text, sel.end);
  };
  const wired = useRef({ web: caps.web, pasteDrop: caps.canPasteDrop && allowFiles });
  wired.current = { web: caps.web, pasteDrop: caps.canPasteDrop && allowFiles };
  const setInput = useCallback((node: TextInput | null) => {
    unwire.current?.();
    unwire.current = null;
    input.current = node;
    const area = asTextArea(node);
    if (area && wired.current.web) unwire.current = wireTextArea(area, wired.current.pasteDrop);
  }, []);
  useEffect(() => () => unwire.current?.(), []);

  function wireTextArea(area: DomTextArea, pasteDrop: boolean): () => void {
    const onKeyDown = (event: DomKeyEvent) => {
      if (event.isComposing) return;
      if (!event.metaKey && !event.ctrlKey && !event.altKey && latestKey.current?.(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      let op: Op | null = null;
      if (mod && !event.altKey && key === "b") op = OPS.bold!.op;
      else if (mod && !event.altKey && key === "i") op = OPS.italic!.op;
      else if (mod && !event.altKey && key === "k") op = OPS.link!.op;
      else if (event.key === "Tab" && !mod && !event.altKey) op = event.shiftKey ? outdent : indent;
      else if (event.key === "Enter" && !mod && !event.shiftKey && !event.altKey) {
        const { text, sel } = current();
        const edit = continueListOnEnter(text, sel);
        if (!edit) return;
        event.preventDefault();
        apply(edit);
        return;
      }
      if (!op) return;
      event.preventDefault();
      event.stopPropagation();
      run(op);
    };
    area.addEventListener("keydown", onKeyDown as (e: never) => void);
    const stopFiles = pasteDrop ? listenForFiles(area, (picked) => void attachRef.current(picked)) : () => undefined;
    return () => {
      area.removeEventListener("keydown", onKeyDown as (e: never) => void);
      stopFiles();
    };
  }

  const sideBySide = allowSideBySide && !caps.compact && width >= SIDE_BY_SIDE_MIN_WIDTH;
  const showPreview = !caps.compact && (sideBySide || preview);
  const previewed = useDebouncedValue(value, PREVIEW_DEBOUNCE_MS);

  // Web: measure the textarea after each change (and when it remounts or reflows). Native
  // reports its content size through onContentSizeChange instead.
  useLayoutEffect(() => {
    if (fill) return;
    const area = asTextArea(input.current);
    const needed = area ? fitHeight(area) : null;
    const room = fitInView ? roomInScroller(area) : null;
    if (needed !== null) setContentHeight(room === null ? needed : Math.min(needed, Math.max(minHeight, room)));
  }, [value, width, fill, sideBySide, showPreview, fitInView, minHeight]);
  // The tabbed preview stops where the text box would: when the scroll view around it is full.
  useLayoutEffect(() => {
    if (!fitInView || !showPreview || sideBySide) return;
    const view = previewBox.current as { getScrollableNode?: () => unknown } | null;
    const room = roomInScroller(view?.getScrollableNode?.() ?? view);
    setPreviewMax(room === null ? null : Math.max(minHeight, room));
  }, [value, width, fitInView, sideBySide, showPreview, minHeight]);
  const toolbar = caps.compact ? COMPACT_TOOLBAR : DESKTOP_TOOLBAR;
  const big = caps.compact;
  const fontSize = big ? TYPE.body : TYPE.row;
  const lineHeight = big ? 22 : 19;

  const field = (
    <TextInput
      ref={setInput}
      accessibilityLabel={label}
      placeholder={placeholder}
      placeholderTextColor={colors.foregroundMuted}
      value={value}
      onChangeText={(text) => {
        onChange(text);
        if (onCaret) caret();
      }}
      onSelectionChange={(e) => {
        selection.current = e.nativeEvent.selection;
        if (onCaret) caret();
      }}
      onContentSizeChange={
        caps.web || fill ? undefined : (e) => setContentHeight(e.nativeEvent.contentSize.height + 22) // padding and border
      }
      autoFocus={autoFocus}
      multiline
      autoCapitalize="sentences"
      style={{
        flex: fill || sideBySide ? 1 : undefined,
        minHeight,
        height: fill ? undefined : Math.max(minHeight, contentHeight),
        color: colors.foreground,
        backgroundColor: colors.surface0,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 6,
        padding: SPACE.md,
        fontFamily: MONO,
        fontSize,
        lineHeight,
        textAlignVertical: "top",
      }}
    />
  );
  const placed = popup ? caretPoint(value, popup.at, sizeOf(input.current)?.width ?? 0, fontSize, lineHeight) : null;
  // Always wrapped, so the popup coming and going doesn't remount the field under the cursor.
  const source = (
    <View style={{ flex: fill || sideBySide ? 1 : undefined }}>
      {field}
      {popup && placed ? <View style={{ position: "absolute", zIndex: 10, top: placed.top, left: placed.left }}>{popup.content}</View> : null}
    </View>
  );

  return (
    <View ref={box} onLayout={onLayout} style={{ gap: SPACE.sm, flex: fill ? 1 : undefined }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: big ? SPACE.md : SPACE.xs }}>
        {/* Preview alone has no text area for them to edit. */}
        {showPreview && !sideBySide ? null : (
          <>
            {toolbar.map((id) => {
              const { icon, hint, op } = OPS[id]!;
              return <ToolButton key={id} theme={theme} icon={icon} hint={hint} big={big} onPress={() => run(op)} />;
            })}
            {caps.canPickFiles && allowFiles ? (
              <ToolButton theme={theme} icon="Paperclip" hint="Attach file…" big={big} onPress={() => void pickFiles().then((picked) => attach(picked))} />
            ) : null}
            {toolbarTools}
          </>
        )}
        <View style={{ flex: 1 }} />
        {toolbarExtra}
        {!caps.compact && !sideBySide ? (
          <View role="tablist" style={{ flexDirection: "row", gap: SPACE.xs }}>
            <Tab theme={theme} label="Write" selected={!preview} onPress={() => setPreview(false)} />
            <Tab theme={theme} label="Preview" selected={preview} onPress={() => setPreview(true)} />
          </View>
        ) : null}
      </View>
      {sideBySide ? (
        <View style={{ flexDirection: "row", gap: SPACE.md, flex: fill ? 1 : undefined, alignItems: "stretch" }}>
          <View style={{ flex: 1 }}>{source}</View>
          <ScrollView
            style={{ flex: 1, minHeight, borderWidth: 1, borderColor: colors.border, borderRadius: 6 }}
            contentContainerStyle={{ padding: SPACE.md }}
          >
            {previewBody ?? <PreviewBody theme={theme} value={previewOf ? previewOf(previewed) : previewed} owner={owner} files={files} />}
          </ScrollView>
        </View>
      ) : showPreview ? (
        // A click on the preview goes back to writing; links and chips claim their own press, and a click that ends a text selection is a copy.
        <ScrollView
          ref={previewBox}
          style={{ minHeight, maxHeight: previewMax ?? undefined, borderWidth: 1, borderColor: colors.border, borderRadius: 6, ...(fill ? { flex: 1 } : { flexGrow: 0 }) }}
          contentContainerStyle={{ flexGrow: 1 }}
        >
          <Pressable onPress={() => hasTextSelection() || setPreview(false)} style={{ flexGrow: 1, padding: SPACE.md }}>
            {previewBody ?? <PreviewBody theme={theme} value={previewOf ? previewOf(value) : value} owner={owner} files={files} />}
          </Pressable>
        </ScrollView>
      ) : (
        source
      )}
      <UploadProgress theme={theme} items={uploads.items} onDismiss={uploads.dismiss} />
      {typeof footer === "string" ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>{footer}</Text>
      ) : footer ? (
        footer
      ) : caps.canPasteDrop && !caps.compact ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>Markdown. Paste or drop files to attach them. ⌘S saves, Esc cancels.</Text>
      ) : null}
    </View>
  );
}

/**
 * Where, in the field, the line under character `at` starts. shortcut: assumes a monospace font about 0.6em wide and
 * wraps by character count, not by word; exact placement would need a mirror of the text area.
 */
function caretPoint(text: string, at: number, width: number, fontSize: number, lineHeight: number): { top: number; left: number } {
  const charWidth = fontSize * 0.6;
  const perLine = Math.max(1, Math.floor((width - 2 * SPACE.md) / charWidth));
  const lines = text.slice(0, at).split("\n");
  const last = lines.pop()!;
  const rows = lines.reduce((n, line) => n + Math.max(1, Math.ceil(line.length / perLine)), 0) + Math.floor(last.length / perLine);
  return { top: SPACE.md + (rows + 1) * lineHeight, left: SPACE.md + (last.length % perLine) * charWidth };
}

function PreviewBody({ theme, value, owner, files }: { theme: PluginTheme; value: string; owner: AttachmentOwner; files: readonly AttachmentView[] }) {
  return value.trim() ? (
    <Markdown source={value} theme={theme} files={{ owner, list: files }} />
  ) : (
    <Text style={{ color: theme.colors.foregroundMuted }}>Nothing to preview.</Text>
  );
}

function ToolButton({ theme, icon, hint, big, onPress }: { theme: PluginTheme; icon: string; hint: string; big: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={hint}
      onPress={onPress}
      style={({ pressed, hovered }: PressState) => ({
        minWidth: big ? 48 : 30,
        height: big ? 44 : 28,
        paddingHorizontal: big ? SPACE.md : SPACE.sm,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed || hovered ? theme.colors.surface2 : big ? theme.colors.surface1 : "transparent",
      })}
    >
      <Icon name={icon} size={big ? 18 : 15} color={theme.colors.foreground} />
    </Pressable>
  );
}
