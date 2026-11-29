import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { expandPrompts } from "../../shared/library.ts";
import { matchPlaceholders, openPlaceholder, placeholderChips, PLACEHOLDER_GROUPS, type PlaceholderChip } from "../../shared/prompt-placeholders.ts";
import { tracksLibraryRpc, tracksPreviewRpc, tracksPreviewTasksRpc } from "../../shared/rpc.ts";
import { withoutRowIds, type TrackDraft } from "../../shared/track-draft.ts";
import type { TrackProblem } from "../../shared/track-schema.ts";
import { BACKLOG, DONE } from "../../shared/tracks.ts";
import { MarkdownEditor } from "../doc/MarkdownEditor.tsx";
import { queryKeys, useDebouncedValue } from "../hooks.ts";
import { MONO } from "../markdown/Markdown.tsx";
import type { Caps } from "../platform.ts";
import { Menu, MenuItem } from "../popover.tsx";
import { Button, ErrorText, inputStyle, QuietLink, SPACE, tint, TYPE, WEIGHT } from "../ui.tsx";
import { setTitle } from "../web.ts";
import { Problems } from "./fields.tsx";

/** A track prompt has no files of its own; the editor needs an owner all the same. */
const NO_FILES = { kind: "draft", id: "drf_trackprompt0" } as const;

/** The preview goes to the server, so it waits for a pause in typing. */
const PREVIEW_DEBOUNCE_MS = 300;

/** What a prompt preview renders: a step's prompt, one of its hook agents', or a Done agent action's (by index). */
export type PreviewTarget = { stepId: string; hook?: number } | { doneAction: number };

/** The shipped library, for the footer's link: the text behind each `{prompts.<name>}` a template uses. */
const SHIPPED_PROMPTS_URL = "https://github.com/thisisraff/paseo-multitrack/tree/main/server/library";

/** What the footer's info mark says on hover. */
const OUTCOME_NOTE = "Multitrack already tells the agent how to report its outcome and where each outcome sends the task, so the prompt only says what to do. The list of attached files is added too.";

/**
 * A prompt of the track (decision 41), a step's or a Done agent action's: a header with its line count and where it
 * comes from and Reset to template when `onReset` is given; then the markdown source editor with the Insert menu in
 * its toolbar, Preview with a task, { completion and live checks.
 */
export function PromptField({
  theme,
  caps,
  draft,
  name,
  value,
  inherited = false,
  problems,
  templateName,
  readOnly,
  onChange,
  onReset,
  previewTarget,
}: {
  theme: PluginTheme;
  caps: Caps;
  draft: TrackDraft;
  /** Whose prompt it is (a step's or an action's name), for its label. */
  name: string;
  value: string;
  /** The prompt follows the built-in's. */
  inherited?: boolean;
  problems: readonly TrackProblem[];
  /** The name of the template the track is based on. */
  templateName?: string;
  readOnly: boolean;
  onChange: (text: string) => void;
  /** "Reset to built-in", for a prompt you made your own. */
  onReset?: () => void;
  previewTarget: PreviewTarget;
}) {
  const { colors } = theme;
  const insert = useRef<((text: string, select?: readonly [number, number], from?: number) => void) | null>(null);
  const chips = placeholderChips([BACKLOG, ...draft.steps, DONE]);
  const lines = value.split("\n").length;
  const listTasks = useRpc(tracksPreviewTasksRpc);
  // Once per track, not polled: a task to preview with doesn't need to be the newest.
  const offered = useQuery({ queryKey: queryKeys.previewTasks(draft.id), queryFn: () => listTasks({ trackId: draft.id }), staleTime: Infinity });
  const tasks = offered.data?.tasks ?? [];
  const readLibrary = useRpc(tracksLibraryRpc);
  // Without a task there's no project, so Preview places the library prompts and leaves a project's as written.
  const library = useQuery({ queryKey: queryKeys.library(), queryFn: () => readLibrary({}) }).data?.prompts ?? {};
  const [taskId, setTaskId] = useState<string | null>(null);
  const picked = tasks.find((t) => t.id === taskId);
  const showPreview = useRef<(() => void) | null>(null);
  // { completion (web only: it reads the text area's keys): the { being typed, and the highlighted row.
  const [typing, setTyping] = useState<{ start: number; query: string; active: number } | null>(null);
  const matches = typing ? matchPlaceholders(chips, typing.query) : [];
  const complete = (chip: PlaceholderChip) => {
    setTyping(null);
    insert.current?.(chip.text, chip.select, typing?.start);
  };
  const keys = useRef<((key: string) => boolean) | null>(null);
  keys.current = (key) => {
    if (!typing) return false;
    if (key === "Escape") return setTyping(null), true;
    if (matches.length === 0) return false;
    if (key === "ArrowDown" || key === "ArrowUp") {
      const step = key === "ArrowDown" ? 1 : matches.length - 1;
      // Functional: keys from the text area's own listener can arrive before a re-render.
      setTyping((t) => t && { ...t, active: (t.active + step) % matches.length });
      return true;
    }
    if (key === "Enter" || key === "Tab") return complete(matches[Math.min(typing.active, matches.length - 1)]!), true;
    return false;
  };
  const source = [lines === 1 ? "1 line" : `${lines} lines`, ...(inherited ? [`from the ${templateName ?? "built-in"} template`] : onReset ? ["edited from template"] : [])].join(" · ");
  return (
    <View style={{ gap: SPACE.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACE.sm }}>
        <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.semibold }}>{name}'s prompt</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{source}</Text>
        <View style={{ flex: 1 }} />
        {onReset && !inherited && !readOnly ? <Button theme={theme} kind="quiet" label="Reset to template" hint={`Reset ${name} to template`} onPress={onReset} /> : null}
      </View>
      {readOnly ? (
        <Text selectable style={{ color: colors.foreground, fontFamily: MONO, fontSize: TYPE.meta, lineHeight: 18, padding: SPACE.md, borderRadius: 6, backgroundColor: colors.surface0 }}>
          {value}
        </Text>
      ) : (
        <MarkdownEditor
          theme={theme}
          caps={caps}
          value={value}
          onChange={onChange}
          owner={NO_FILES}
          files={[]}
          label={`Prompt for ${name}`}
          allowFiles={false}
          insertRef={insert}
          minHeight={160}
          showPreviewRef={showPreview}
          sideBySide
          toolbarTools={<InsertMenu theme={theme} chips={chips} label="{ }" align="start" onInsert={(chip) => insert.current?.(chip.text, chip.select)} />}
          previewOf={(text) => expandPrompts(text, library, { keepMissing: true }).text}
          toolbarExtra={
            <PreviewPicker
              theme={theme}
              tasks={tasks}
              picked={picked}
              onPick={(id) => {
                setTaskId(id);
                showPreview.current?.();
              }}
            />
          }
          previewBody={picked ? <TaskPreview theme={theme} draft={draft} target={previewTarget} taskId={picked.id} /> : undefined}
          keyRef={caps.web ? keys : undefined}
          onCaret={
            caps.web
              ? (text, cursor) => {
                  const at = openPlaceholder(text, cursor);
                  setTyping((t) => (at ? { ...at, active: t && t.start === at.start ? t.active : 0 } : null));
                }
              : undefined
          }
          popup={
            typing && matches.length
              ? {
                  at: typing.start,
                  content: (
                    <View {...({ role: "listbox" } as object)} aria-label="Placeholder suggestions" style={[panel(theme), { width: 360, maxHeight: 320 }]}>
                      <ScrollView>
                        <PlaceholderGroups
                          theme={theme}
                          chips={matches}
                          row={(chip, i) => (
                            <PlaceholderRow key={chip.text} theme={theme} chip={chip} role="option" active={i === typing.active} onPress={() => complete(chip)} />
                          )}
                        />
                      </ScrollView>
                    </View>
                  ),
                }
              : null
          }
          footer={
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACE.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>Outcome instructions are added for you</Text>
              <View ref={(node: unknown) => setTitle(node, OUTCOME_NOTE)} accessibilityLabel={OUTCOME_NOTE}>
                <Icon name="Info" size={12} color={colors.foregroundMuted} />
              </View>
              <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>{caps.web ? "· Type { for placeholders · " : "· "}⌘S saves the track, Esc leaves the field ·</Text>
              <QuietLink theme={theme} label="See all default prompts" onPress={() => void openExternalUrl(SHIPPED_PROMPTS_URL).catch(() => undefined)} />
            </View>
          }
        />
      )}
      <Problems theme={theme} problems={problems} />
    </View>
  );
}

/** A floating list's panel. */
const panel = (theme: PluginTheme) =>
  ({
    paddingVertical: SPACE.xs,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    shadowColor: "#000",
    shadowOpacity: 0.3,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
  }) as const;

/** Placeholders under their group's heading, in the groups' order; `row` draws each, given its place in `chips`. */
function PlaceholderGroups({ theme, chips, row }: { theme: PluginTheme; chips: readonly PlaceholderChip[]; row: (chip: PlaceholderChip, index: number) => ReactNode }) {
  return (
    <>
      {PLACEHOLDER_GROUPS.map((group) => {
        const inGroup = chips.filter((c) => c.group === group);
        if (inGroup.length === 0) return null;
        return (
          <View key={group}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.small, fontWeight: WEIGHT.semibold, paddingHorizontal: SPACE.md, paddingTop: SPACE.sm }}>{group}</Text>
            {inGroup.map((chip) => row(chip, chips.indexOf(chip)))}
          </View>
        );
      })}
    </>
  );
}

/** One placeholder and its one-line description. */
function PlaceholderRow({ theme, chip, role, active = false, onPress }: { theme: PluginTheme; chip: PlaceholderChip; role: "menuitem" | "option"; active?: boolean; onPress: () => void }) {
  const { colors } = theme;
  return (
    <Pressable
      role={role}
      aria-selected={role === "option" ? active : undefined}
      accessibilityLabel={chip.text}
      focusable={role === "menuitem"}
      onPress={onPress}
      style={(state) => ({
        paddingHorizontal: SPACE.md,
        paddingVertical: SPACE.xs,
        marginHorizontal: SPACE.xs,
        borderRadius: 4,
        backgroundColor: active || (state as { hovered?: boolean }).hovered ? colors.surface2 : "transparent",
      })}
    >
      <Text style={{ color: colors.foreground, fontFamily: MONO, fontSize: TYPE.meta }}>{chip.text}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>{chip.description}</Text>
    </Pressable>
  );
}

/**
 * Insert ("{ }" in a prompt's toolbar): the placeholders `chips` holds, grouped, with a search field, in the house menu. Picking one inserts it
 * through `onInsert`, a tick after the menu closes, so focus is back in the field it lands in.
 */
export function InsertMenu({ theme, chips, label = "{ } Insert", align = "end", onInsert }: { theme: PluginTheme; chips: readonly PlaceholderChip[]; /** "{ }" alone in an editor's toolbar, beside its formatting buttons. */ label?: string; /** Which edge of the button the menu lines up with. */ align?: "start" | "end"; onInsert: (chip: PlaceholderChip) => void }) {
  const anchor = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const close = () => {
    setOpen(false);
    setQuery("");
  };
  const shown = matchPlaceholders(chips, query);
  return (
    <View ref={anchor}>
      <Button theme={theme} kind="quiet" label={label} hint="Insert placeholder" onPress={() => setOpen(true)} />
      {open ? (
        <Menu theme={theme} label="Placeholders" anchor={anchor} align={align} width={360} focusItems={false} onClose={close}>
          <View style={{ paddingHorizontal: SPACE.sm, paddingBottom: SPACE.xs }}>
            <TextInput
              autoFocus
              accessibilityLabel="Search placeholders"
              placeholder="Search placeholders"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={query}
              onChangeText={setQuery}
              style={[inputStyle(theme), { fontSize: TYPE.row }]}
            />
          </View>
          <ScrollView style={{ maxHeight: 360 }}>
            <PlaceholderGroups
              theme={theme}
              chips={shown}
              row={(chip) => (
                <PlaceholderRow
                  key={chip.text}
                  theme={theme}
                  chip={chip}
                  role="menuitem"
                  onPress={() => {
                    close();
                    // After the menu has handed focus back to its button, so the field keeps it.
                    setTimeout(() => onInsert(chip), 0);
                  }}
                />
              )}
            />
            {shown.length === 0 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta, padding: SPACE.md }}>No placeholder matches.</Text> : null}
          </ScrollView>
        </Menu>
      ) : null}
    </View>
  );
}

/** Why the picker is off on a track without tasks. */
const NO_TASKS = "The preview needs one of this track's tasks to show the prompt exactly as an agent gets it, and this track has none yet.";

type PreviewTask = { id: string; key: string; title: string; step: string };

/**
 * "Preview with <task> ▾" in the editor's toolbar: the track's tasks (`tracks.preview-tasks`) with a search field, and
 * No task. Dashed while nothing is picked; off, with why on hover, on a track without tasks.
 */
function PreviewPicker({ theme, tasks, picked, onPick }: { theme: PluginTheme; tasks: readonly PreviewTask[]; picked: PreviewTask | undefined; onPick: (taskId: string | null) => void }) {
  const { colors } = theme;
  const anchor = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const close = () => {
    setOpen(false);
    setQuery("");
  };
  const choose = (taskId: string | null) => () => {
    close();
    onPick(taskId);
  };
  const off = tasks.length === 0;
  const q = query.trim().toLowerCase();
  const shown = tasks.filter((t) => `${t.key} ${t.title} ${t.step}`.toLowerCase().includes(q));
  const label = picked ? `Preview with ${picked.key} ${picked.title}` : "Preview with a task";
  return (
    <View ref={anchor}>
      <Pressable
        ref={(node: unknown) => setTitle(node, off ? NO_TASKS : "")}
        accessibilityRole="button"
        accessibilityLabel={label}
        aria-haspopup="menu"
        aria-disabled={off}
        disabled={off}
        onPress={() => setOpen(true)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: SPACE.xs,
          maxWidth: 280,
          paddingHorizontal: SPACE.sm,
          paddingVertical: SPACE.xs,
          borderRadius: 6,
          borderWidth: 1,
          borderStyle: picked ? "solid" : "dashed",
          borderColor: colors.border,
          opacity: off ? 0.5 : 1,
        }}
      >
        <Text style={{ color: picked ? colors.foreground : colors.foregroundMuted, fontSize: TYPE.meta, flexShrink: 1 }} numberOfLines={1}>
          {label}
        </Text>
        <Icon name="ChevronDown" size={12} color={colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <Menu theme={theme} label="Preview with" anchor={anchor} align="end" width={360} focusItems={false} onClose={close}>
          <View style={{ paddingHorizontal: SPACE.sm, paddingBottom: SPACE.xs }}>
            <TextInput
              autoFocus
              accessibilityLabel="Search tasks"
              placeholder="Search tasks"
              placeholderTextColor={colors.foregroundMuted}
              value={query}
              onChangeText={setQuery}
              style={[inputStyle(theme), { fontSize: TYPE.row }]}
            />
          </View>
          <MenuItem theme={theme} label="No task · placeholders as written" checked={!picked} onPress={choose(null)} />
          <ScrollView style={{ maxHeight: 320 }}>
            {shown.map((t) => (
              <MenuItem key={t.id} theme={theme} label={`${t.key} ${t.title} · ${t.step}`} checked={picked?.id === t.id} onPress={choose(t.id)} />
            ))}
          </ScrollView>
        </Menu>
      ) : null}
    </View>
  );
}

/**
 * The prompt as `taskId`'s agent would get it now, from the unsaved draft (`tracks.preview`), with each value a
 * placeholder filled tinted and its placeholder on hover. Read-only: it's the editor's Preview while a task is picked.
 */
function TaskPreview({ theme, draft, target, taskId }: { theme: PluginTheme; draft: TrackDraft; target: PreviewTarget; taskId: string }) {
  const { colors } = theme;
  const preview = useRpc(tracksPreviewRpc);
  const mutation = useMutation({ mutationFn: preview });
  const { mutate } = mutation;
  const settled = useDebouncedValue(draft, PREVIEW_DEBOUNCE_MS);
  // Re-render the preview once the draft settles. Until then `current` is false, so it never shows
  // the prompt as it used to be.
  // By value, so a parent passing a new object each render doesn't preview again.
  const targetKey = JSON.stringify(target);
  // The draft the last preview was asked for: the wire gets a copy without the editor's row ids.
  const sentFrom = useRef<TrackDraft | null>(null);
  useEffect(() => {
    sentFrom.current = settled;
    mutate({ draft: withoutRowIds(settled), target: JSON.parse(targetKey) as PreviewTarget, taskId });
  }, [mutate, settled, targetKey, taskId]);
  const sent = mutation.variables;
  const current = sent !== undefined && sentFrom.current === draft && JSON.stringify(sent.target) === targetKey && sent.taskId === taskId;
  if (current && mutation.error) return <ErrorText theme={theme} error={mutation.error} />;
  if (!current || !mutation.data) return <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>Rendering…</Text>;
  return (
    <Text selectable accessibilityLabel="Prompt preview" style={{ color: colors.foreground, fontFamily: MONO, fontSize: TYPE.meta, lineHeight: 18 }}>
      {mutation.data.parts.map((part, i) =>
        part.placeholder ? (
          <Text key={i} ref={(node: unknown) => setTitle(node, part.placeholder!)} style={{ backgroundColor: tint(colors.accent), color: colors.foreground }}>
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}
