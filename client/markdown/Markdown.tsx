import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Lexer, type Token, type Tokens } from "../vendor/marked.js";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, Text, View, type TextStyle } from "react-native";
import { MAX_INLINE_IMAGE_BYTES, parseRef } from "../../shared/attachment-refs.ts";
import { fileKind } from "../../shared/file-kind.ts";
import type { AttachmentOwner, AttachmentView } from "../../shared/rpc.ts";
import { AttachmentChip } from "./AttachmentChip.tsx";
import { AttachmentImage } from "./AttachmentImage.tsx";
import { AttachmentVideo } from "./AttachmentVideo.tsx";
import { SPACE, TYPE, WEIGHT } from "../ui.tsx";
import { sizeOf } from "../web.ts";

export const MONO = Platform.select({ ios: "Menlo", android: "monospace", default: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" });

const LINE_HEIGHT = 20;

/** The files `attachment:` references resolve against. Without it, references show as plain chips. */
export interface DocFiles {
  owner: AttachmentOwner;
  list: readonly AttachmentView[];
  /** Opens a file with the OS (only where that's possible). */
  onOpen?: (name: string) => void;
  /** Video references play inline as cards (`Caps.canPlayVideo`: web only). Otherwise they're chips. */
  playVideo?: boolean;
}

/**
 * GitHub-flavored markdown, rendered with React Native views from marked's token tree (no DOM, no
 * HTML). Checkboxes are numbered in document order, the same order `toggleTask` counts in.
 */
export function Markdown({
  source,
  theme,
  files,
  onToggleTask,
  collapsedLines,
  onExpand,
  inlineToggle = true,
  muted,
}: {
  source: string;
  theme: PluginTheme;
  files?: DocFiles;
  /** Makes checkboxes pressable. Gets the checkbox's index in the document. */
  onToggleTask?: (index: number) => void;
  /** Shows only about this many lines of text, with "See more". Video cards go above them, at full size. */
  collapsedLines?: number;
  /** Adds an "Expand" link under the text (with "See more" when it's cut). */
  onExpand?: () => void;
  /** Off where the page offers its own See more ↗ (the full doc): the cut text then only fades out with "…". */
  inlineToggle?: boolean;
  muted?: boolean;
}) {
  const tokens = useMemo(() => Lexer.lex(source, { gfm: true }), [source]);
  // Built in one pass during this render, so checkbox numbers follow document order.
  const videosAbove: AttachmentView[] = [];
  const ctx: Ctx = { theme, files, onToggleTask, tasks: { next: 0 }, color: muted ? theme.colors.foregroundMuted : theme.colors.foreground, videosAbove: collapsedLines ? videosAbove : undefined };
  const content = blocks(tokens, ctx);
  const body = <View style={{ gap: SPACE.md }}>{content}</View>;
  if (!collapsedLines) return body;
  return (
    <View style={{ gap: SPACE.sm }}>
      {videosAbove.map((file) => <AttachmentVideo key={file.name} owner={files!.owner} file={file} theme={theme} />)}
      {content.length || onExpand ? <Collapsed theme={theme} maxHeight={collapsedLines * LINE_HEIGHT} onExpand={onExpand} inlineToggle={inlineToggle}>{body}</Collapsed> : null}
    </View>
  );
}

/** Clips to `maxHeight` with an ellipsis and a "See more" toggle (only when the content is taller), plus an optional "Expand". */
function Collapsed({ theme, maxHeight, onExpand, inlineToggle, children }: { theme: PluginTheme; maxHeight: number; onExpand?: () => void; inlineToggle: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [height, setHeight] = useState(0);
  const body = useRef<View>(null);
  // onLayout reports after the first paint, so the "…" and See more would appear a frame late and push what's below.
  // A hidden page (the board under a doc screen) reports 0; keeping the last height shows it unchanged when it's back.
  useLayoutEffect(() => {
    const measured = sizeOf(body.current)?.height;
    if (measured) setHeight(measured);
  }, []);
  const overflows = height > maxHeight + 4;
  const toggle = overflows && inlineToggle;
  return (
    <View style={{ gap: SPACE.xs }}>
      <View style={{ maxHeight: open ? undefined : maxHeight, overflow: "hidden" }}>
        <View ref={body} onLayout={(e) => e.nativeEvent.layout.height > 0 && setHeight(e.nativeEvent.layout.height)}>{children}</View>
      </View>
      {overflows && !open ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.body, lineHeight: 14 }}>…</Text> : null}
      {toggle || onExpand ? (
        <View style={{ flexDirection: "row", gap: SPACE.md }}>
          {toggle ? (
            <Pressable accessibilityRole="button" onPress={() => setOpen(!open)} style={{ paddingVertical: SPACE.xs }}>
              <Text style={{ color: theme.colors.foreground, fontSize: TYPE.meta, fontWeight: WEIGHT.medium }}>{open ? "See less" : "See more"}</Text>
            </Pressable>
          ) : null}
          {onExpand ? (
            <Pressable accessibilityRole="button" onPress={onExpand} style={{ paddingVertical: SPACE.xs }}>
              <Text style={{ color: theme.colors.foreground, fontSize: TYPE.meta, fontWeight: WEIGHT.medium }}>Expand</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

interface Ctx {
  theme: PluginTheme;
  files?: DocFiles;
  onToggleTask?: (index: number) => void;
  /** Running checkbox number, shared by nested contexts. */
  tasks: { next: number };
  color: string;
  /** In folded markdown: collects the video cards, which a clip would crop, for above the fold. */
  videosAbove?: AttachmentView[];
}

function blocks(tokens: readonly Token[], ctx: Ctx): ReactNode[] {
  return tokens.map((t, i) => block(t, ctx, i)).filter((n) => n !== null);
}

function block(token: Token, ctx: Ctx, key: number): ReactNode {
  const { colors } = ctx.theme;
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "heading": {
      const t = token as Tokens.Heading;
      const size = t.depth === 1 ? TYPE.title : t.depth === 2 ? TYPE.body : TYPE.row;
      return (
        <Text key={key} accessibilityRole="header" style={{ color: ctx.color, fontSize: size, lineHeight: size + 6, fontWeight: WEIGHT.semibold, marginTop: t.depth <= 2 ? SPACE.xs : 0 }}>
          {inlines(t.tokens, ctx)}
        </Text>
      );
    }
    case "paragraph":
    case "text": {
      const t = token as Tokens.Paragraph | Tokens.Text;
      return paragraph("tokens" in t && t.tokens ? t.tokens : [{ type: "text", raw: t.text, text: t.text } as Tokens.Text], ctx, key);
    }
    case "code":
      return (
        <View key={key} style={{ backgroundColor: colors.surface1, borderRadius: 6, borderWidth: 1, borderColor: colors.border }}>
          <ScrollView horizontal contentContainerStyle={{ padding: SPACE.md }}>
            <Text selectable style={{ color: ctx.color, fontFamily: MONO, fontSize: TYPE.meta, lineHeight: 18 }}>
              {(token as Tokens.Code).text}
            </Text>
          </ScrollView>
        </View>
      );
    case "blockquote": {
      const quoted = blocks((token as Tokens.Blockquote).tokens, { ...ctx, color: colors.foregroundMuted });
      return quoted.length ? (
        <View key={key} style={{ borderLeftWidth: 3, borderLeftColor: colors.border, paddingLeft: SPACE.md, gap: SPACE.sm }}>
          {quoted}
        </View>
      ) : null;
    }
    case "list":
      return list(token as Tokens.List, ctx, key);
    case "table":
      return table(token as Tokens.Table, ctx, key);
    case "hr":
      return <View key={key} style={{ height: 1, backgroundColor: colors.border, marginVertical: SPACE.xs }} />;
    case "html":
      return (
        <Text key={key} style={{ color: colors.foregroundMuted, fontFamily: MONO, fontSize: TYPE.meta }}>
          {(token as Tokens.HTML).text.trimEnd()}
        </Text>
      );
    default:
      return "tokens" in token && Array.isArray(token.tokens) ? paragraph(token.tokens as Token[], ctx, key) : null;
  }
}

/**
 * Inline content. Attachment images and videos that resolve break out as their own blocks;
 * everything else flows as nested Text.
 */
function paragraph(tokens: readonly Token[], ctx: Ctx, key: number): ReactNode {
  const runs: (Token[] | Tokens.Image | Tokens.Link)[] = [];
  // Set right after a video that moved above the fold, so the text around it closes up.
  let moved = false;
  for (const token of tokens) {
    const video = token.type === "image" || token.type === "link" ? inlineVideo(token as Tokens.Image | Tokens.Link, ctx) : null;
    if (video && ctx.videosAbove) {
      if (!ctx.videosAbove.includes(video)) ctx.videosAbove.push(video);
      moved = true;
      continue;
    }
    if (moved && token.type === "br") continue;
    const t = moved && token.type === "text" ? { ...token, text: (token as Tokens.Text).text.trimStart() } : token;
    moved = false;
    if (t.type === "image" && inlineImage(t as Tokens.Image, ctx)) runs.push(t as Tokens.Image);
    else if (video) runs.push(t as Tokens.Image | Tokens.Link);
    else {
      const last = runs.at(-1);
      if (Array.isArray(last)) last.push(t);
      else runs.push([t]);
    }
  }
  const text = (run: Token[], key: number) => (
    <Text key={key} selectable style={{ color: ctx.color, fontSize: TYPE.body, lineHeight: LINE_HEIGHT }}>
      {inlines(run, ctx)}
    </Text>
  );
  const blank = (run: Token[]) => run.every((t) => t.type === "text" && !t.raw.trim());
  if (runs.every((run) => Array.isArray(run) && blank(run))) return null;
  if (runs.length === 1 && Array.isArray(runs[0])) return text(runs[0], key);
  return (
    <View key={key} style={{ gap: SPACE.sm }}>
      {runs.map((run, i) => {
        if (Array.isArray(run)) return blank(run) ? null : text(run, i);
        const video = inlineVideo(run, ctx);
        if (video) return <AttachmentVideo key={i} owner={ctx.files!.owner} file={video} theme={ctx.theme} />;
        const file = inlineImage(run as Tokens.Image, ctx)!;
        return <AttachmentImage key={i} owner={ctx.files!.owner} file={file} alt={run.text} theme={ctx.theme} onOpen={ctx.files?.onOpen} />;
      })}
    </View>
  );
}

/** The attachment an image token shows inline, if it's an image file that exists and isn't huge. */
function inlineImage(t: Tokens.Image, ctx: Ctx): AttachmentView | null {
  const name = parseRef(t.href);
  const file = name !== null ? ctx.files?.list.find((f) => f.name === name) : undefined;
  return file && fileKind(file.name, file.mime).isImage && file.size <= MAX_INLINE_IMAGE_BYTES ? file : null;
}

/** The attachment a link or image token plays inline, if it's a playable video that exists and playing is on. */
function inlineVideo(t: Tokens.Image | Tokens.Link, ctx: Ctx): AttachmentView | null {
  if (!ctx.files?.playVideo) return null;
  const name = parseRef(t.href);
  const file = name !== null ? ctx.files.list.find((f) => f.name === name) : undefined;
  return file && fileKind(file.name, file.mime).isVideo ? file : null;
}

function inlines(tokens: readonly Token[] | undefined, ctx: Ctx, style?: TextStyle): ReactNode[] {
  return (tokens ?? []).map((t, i) => inline(t, ctx, i, style));
}

function inline(token: Token, ctx: Ctx, key: number, style?: TextStyle): ReactNode {
  const { colors } = ctx.theme;
  switch (token.type) {
    case "text": {
      const t = token as Tokens.Text;
      if (t.tokens?.length) return <Text key={key} style={style}>{inlines(t.tokens, ctx, style)}</Text>;
      return <Text key={key} style={style}>{decodeEntities(t.text)}</Text>;
    }
    case "escape":
      return <Text key={key} style={style}>{(token as Tokens.Escape).text}</Text>;
    case "strong":
      return <Text key={key} style={{ ...style, fontWeight: WEIGHT.semibold }}>{inlines((token as Tokens.Strong).tokens, ctx, { ...style, fontWeight: WEIGHT.semibold })}</Text>;
    case "em":
      return <Text key={key} style={{ ...style, fontStyle: "italic" }}>{inlines((token as Tokens.Em).tokens, ctx, { ...style, fontStyle: "italic" })}</Text>;
    case "del":
      return (
        <Text key={key} style={{ ...style, textDecorationLine: "line-through" }}>
          {inlines((token as Tokens.Del).tokens, ctx, { ...style, textDecorationLine: "line-through" })}
        </Text>
      );
    case "codespan":
      return (
        <Text key={key} style={{ fontFamily: MONO, fontSize: TYPE.meta, backgroundColor: colors.surface2, color: ctx.color }}>
          {` ${(token as Tokens.Codespan).text} `}
        </Text>
      );
    case "br":
      return <Text key={key}>{"\n"}</Text>;
    case "link": {
      const t = token as Tokens.Link;
      const name = parseRef(t.href);
      if (name !== null) return <Text key={key} onPress={swallowPress}><AttachmentChip name={name} files={ctx.files} theme={ctx.theme} /></Text>;
      const external = /^https?:\/\//i.test(t.href);
      return (
        <Text
          key={key}
          accessibilityRole="link"
          onPress={external ? () => void openExternalUrl(t.href).catch(() => undefined) : swallowPress}
          style={{ ...style, color: colors.accent, textDecorationLine: "underline" }}
        >
          {inlines(t.tokens, ctx, { ...style, color: colors.accent })}
        </Text>
      );
    }
    case "image": {
      const t = token as Tokens.Image;
      const name = parseRef(t.href);
      if (name !== null) return <Text key={key} onPress={swallowPress}><AttachmentChip name={name} files={ctx.files} theme={ctx.theme} /></Text>;
      // External images aren't fetched: they show as a link.
      const external = /^https?:\/\//i.test(t.href);
      return (
        <Text
          key={key}
          accessibilityRole="link"
          onPress={external ? () => void openExternalUrl(t.href).catch(() => undefined) : swallowPress}
          style={{ color: colors.accent, textDecorationLine: "underline" }}
        >
          {`🖼️ ${t.text || t.href}`}
        </Text>
      );
    }
    case "html":
      return (
        <Text key={key} style={{ ...style, color: colors.foregroundMuted }}>
          {(token as Tokens.HTML).text}
        </Text>
      );
    case "checkbox":
      return null;
    default:
      return "tokens" in token && Array.isArray(token.tokens) ? (
        <Text key={key} style={style}>{inlines(token.tokens as Token[], ctx, style)}</Text>
      ) : (
        <Text key={key} style={style}>{"text" in token ? String(token.text) : token.raw}</Text>
      );
  }
}

// Links, chips and checkboxes always claim their press, even when they do nothing, so it never
// reaches a pressable around the markdown (the doc screen's click-to-edit). A disabled Pressable
// lets the click through, hence aria-disabled on the checkbox instead.
function swallowPress(): void {}

function list(list: Tokens.List, ctx: Ctx, key: number): ReactNode {
  const { colors } = ctx.theme;
  const start = typeof list.start === "number" ? list.start : 1;
  const items = list.items.map((item, i) => {
    const rest = item.tokens.filter((t) => t.type !== "checkbox");
    let marker: ReactNode;
    if (item.task) {
      const index = ctx.tasks.next++;
      const toggle = ctx.onToggleTask;
      marker = (
        <Pressable
          accessibilityRole="checkbox"
          aria-checked={!!item.checked}
          aria-disabled={!toggle}
          onPress={toggle ? () => toggle(index) : swallowPress}
          hitSlop={6}
          style={{ width: 18, alignItems: "center" }}
        >
          <View style={{ height: LINE_HEIGHT, justifyContent: "center" }}>
            <Icon name={item.checked ? "SquareCheck" : "Square"} size={14} color={item.checked ? colors.statusSuccess : colors.foregroundMuted} />
          </View>
        </Pressable>
      );
    } else {
      marker = (
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.body, lineHeight: LINE_HEIGHT, minWidth: list.ordered ? 22 : 12, textAlign: "right" }}>
          {list.ordered ? `${start + i}.` : "•"}
        </Text>
      );
    }
    const body = blocks(rest, ctx);
    // Its only content was a video that moved above the fold. A task keeps its checkbox.
    if (ctx.videosAbove && !item.task && !body.length) return null;
    return (
      <View key={i} style={{ flexDirection: "row", gap: SPACE.sm, alignItems: "flex-start" }}>
        {marker}
        <View style={{ flex: 1, gap: SPACE.xs, opacity: item.task && item.checked ? 0.7 : 1 }}>{body}</View>
      </View>
    );
  });
  if (ctx.videosAbove && items.every((item) => item === null)) return null;
  return (
    <View key={key} style={{ gap: list.loose ? SPACE.sm : SPACE.xs }}>
      {items}
    </View>
  );
}

function table(table: Tokens.Table, ctx: Ctx, key: number): ReactNode {
  const { colors } = ctx.theme;
  const widths = table.header.map((h, c) => {
    const longest = Math.max(h.text.length, ...table.rows.map((r) => r[c]?.text.length ?? 0));
    return Math.min(320, Math.max(64, longest * 7.5 + 20));
  });
  const cell = (c: Tokens.TableCell, i: number, header: boolean) => (
    <View key={i} style={{ width: widths[i], padding: SPACE.sm, borderRightWidth: i < widths.length - 1 ? 1 : 0, borderRightColor: colors.border }}>
      <Text style={{ color: ctx.color, fontSize: TYPE.row, lineHeight: 18, fontWeight: header ? WEIGHT.semibold : WEIGHT.regular, textAlign: (table.align[i] ?? "left") as TextStyle["textAlign"] }}>
        {inlines(c.tokens, ctx)}
      </Text>
    </View>
  );
  return (
    <ScrollView key={key} horizontal>
      <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 6 }}>
        <View style={{ flexDirection: "row", backgroundColor: colors.surface1 }}>{table.header.map((c, i) => cell(c, i, true))}</View>
        {table.rows.map((row, r) => (
          <View key={r} style={{ flexDirection: "row", borderTopWidth: 1, borderTopColor: colors.border }}>
            {row.map((c, i) => cell(c, i, false))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** marked leaves character references in text tokens as written. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (whole, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[ref.toLowerCase()] ?? whole;
  });
}
