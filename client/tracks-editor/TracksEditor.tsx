import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { z } from "zod";
import { tracksNewRpc, tracksOpenFileRpc, type newTrackFromSchema } from "../../shared/rpc.ts";
import { addStep, moveStep, problemPlace, removeStep, type TrackDraft } from "../../shared/track-draft.ts";
import { defaultItem, firstSelection, keepSelection, selectionFor, type ItemSelection } from "../../shared/track-flow.ts";
import { keyPrefix } from "../../shared/task-key.ts";
import { BACKLOG, DONE } from "../../shared/tracks.ts";
import type { Caps } from "../platform.ts";
import { DialogPanel, Menu, MenuItem } from "../popover.tsx";
import { useTracks } from "../tracks.ts";
import { Button, ErrorText, IconButton, LinkButton, SPACE, Tab, TYPE, WEIGHT } from "../ui.tsx";
import { activeElement, asElement, onBeforeUnload, onDocumentKeyDown } from "../web.ts";
import { Choice, TextField } from "./fields.tsx";
import { DeleteTrackDialog } from "./DeleteTrackDialog.tsx";
import { FlowBand } from "./FlowBand.tsx";
import { ItemBody } from "./ItemBody.tsx";
import { ParametersPanel } from "./ParametersPanel.tsx";
import { RunOrder } from "./RunOrder.tsx";
import { SaveDialog } from "./SaveDialog.tsx";
import { TrackSettings } from "./TrackSettings.tsx";
import { useTrackEditor, type EditorSelection, type FreshTrack } from "./useTrackEditor.ts";
import { YamlTab } from "./YamlTab.tsx";

type NewTrackFrom = z.output<typeof newTrackFromSchema>;

/** The parameters panel keeps its width; the main area takes the rest. */
const PANEL_WIDTH = 300;
/** Room under the scrolled content, so the floating save bar never covers its end. */
const SAVE_BAR_ROOM = SPACE.xxxl * 3;

/**
 * The track editor, a view of the Tasks page (decision 41): a top bar with the track switcher, the
 * flow band across the top, the parameters panel on the left, the run order and the selected item's
 * body on the right, and the save bar while there are unsaved changes.
 */
export function TracksEditor({ theme, caps, trackId: initial, onBack }: { theme: PluginTheme; caps: Caps; trackId: string | null; onBack: () => void }) {
  const tracks = useTracks();
  const [selection, setSelection] = useState<EditorSelection>({ trackId: initial ?? tracks.list()[0]?.id ?? "feature" });
  // Each new draft gets its own pane, even when the previous one is still open.
  const [drafts, setDrafts] = useState(0);
  const [creating, setCreating] = useState(false);
  // The draft lives in TrackPane, which remounts per track, so leaving with unsaved edits asks first.
  const [dirty, setDirty] = useState(false);
  const [leaving, setLeaving] = useState<EditorSelection | "back" | null>(null);
  // The pane holds the draft; the switcher lists a new track under the name being typed.
  const [draftName, setDraftName] = useState<string | null>(null);
  const leave = (to: EditorSelection | "back") => {
    setLeaving(null);
    if (to === "back") return onBack();
    // A new track is unsaved from the start; don't wait for its pane to say so.
    setDirty("fresh" in to);
    setDraftName(null);
    if ("fresh" in to) setDrafts((n) => n + 1);
    setSelection(to);
  };
  const go = (to: EditorSelection | "back") => (dirty ? setLeaving(to) : leave(to));
  // The pane's save, for the leave dialog: false when the draft has problems, so nothing is saved.
  const saveRef = useRef<((after: () => void) => boolean) | null>(null);
  const trackId = "trackId" in selection ? selection.trackId : null;
  const fresh = "fresh" in selection ? selection.fresh : null;
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <TrackPane
        key={fresh ? `new-${drafts}` : trackId!}
        theme={theme}
        caps={caps}
        selection={selection}
        nav={
          <>
            <LinkButton theme={theme} label="← Tasks" onPress={() => go("back")} />
            <TrackSwitcher
              theme={theme}
              current={trackId}
              name={draftName ?? (fresh ? fresh.definition.draft.name : (tracks.find(trackId ?? "")?.name ?? trackId ?? ""))}
              fresh={!!fresh}
              onOpen={(id) => id !== trackId && go({ trackId: id })}
              onNew={() => setCreating(true)}
            />
          </>
        }
        saveRef={saveRef}
        onDirtyChange={setDirty}
        onNameChange={setDraftName}
        onCreated={(id) => {
          setDirty(false);
          setSelection({ trackId: id });
        }}
        onDeleted={(targetId) => {
          setDirty(false);
          setSelection({ trackId: targetId });
        }}
      />
      {creating ? (
        <DialogPanel theme={theme} label="Create a track" onClose={() => setCreating(false)}>
          <NewTrackForm
            theme={theme}
            onCreate={(created) => {
              setCreating(false);
              go({ fresh: created });
            }}
            onCancel={() => setCreating(false)}
          />
        </DialogPanel>
      ) : null}
      {leaving ? (
        <DialogPanel theme={theme} label="Unsaved changes" width={400} onClose={() => setLeaving(null)}>
          <Text style={{ color: theme.colors.foreground, fontSize: TYPE.row }}>This track has unsaved changes. Leaving discards them.</Text>
          <View style={{ flexDirection: "row", gap: SPACE.sm }}>
            <Button
              theme={theme}
              kind="primary"
              label="Save"
              hint="Save and leave"
              onPress={() => {
                const to = leaving;
                setLeaving(null);
                // Leaves once the save has written the file; problems, the stranded-tasks dialog or a failure keep you here.
                saveRef.current?.(() => leave(to));
              }}
            />
            <Button theme={theme} kind="danger" label="Discard and leave" onPress={() => leave(leaving)} />
            <Button theme={theme} label="Keep editing" onPress={() => setLeaving(null)} />
          </View>
        </DialogPanel>
      ) : null}
    </View>
  );
}

/** The track's name ▾, opening your tracks, an unsaved new track, and New track. */
function TrackSwitcher({ theme, current, name, fresh, onOpen, onNew }: { theme: PluginTheme; current: string | null; name: string; fresh: boolean; onOpen: (trackId: string) => void; onNew: () => void }) {
  const tracks = useTracks();
  const anchor = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const close = (then: () => void) => () => {
    setOpen(false);
    then();
  };
  return (
    <View ref={anchor}>
      <Pressable accessibilityRole="button" accessibilityLabel="Switch track" aria-haspopup="menu" onPress={() => setOpen(true)} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
        <Text style={{ color: theme.colors.foreground, fontSize: TYPE.title, fontWeight: WEIGHT.semibold }}>{name || "Untitled"}</Text>
        <Icon name="ChevronDown" size={14} color={theme.colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <Menu theme={theme} label="Tracks" anchor={anchor} onClose={() => setOpen(false)}>
          {tracks.list().map((t) => (
            <MenuItem key={t.id} theme={theme} label={t.name} checked={t.id === current} onPress={close(() => onOpen(t.id))} />
          ))}
          {fresh ? <MenuItem theme={theme} label={`${name} · new, not saved`} checked onPress={() => setOpen(false)} /> : null}
          <MenuItem theme={theme} icon="Plus" label="New track" onPress={close(onNew)} />
        </Menu>
      ) : null}
    </View>
  );
}

function TrackPane({
  theme,
  caps,
  selection,
  nav,
  saveRef,
  onDirtyChange,
  onNameChange,
  onCreated,
  onDeleted,
}: {
  theme: PluginTheme;
  caps: Caps;
  selection: EditorSelection;
  /** ← Tasks and the track switcher, at the start of the top bar. */
  nav: ReactNode;
  saveRef: MutableRefObject<((after: () => void) => boolean) | null>;
  onDirtyChange: (dirty: boolean) => void;
  onNameChange: (name: string | null) => void;
  onCreated: (trackId: string) => void;
  /** The track is deleted; its tasks went to `targetTrackId`. */
  onDeleted: (targetTrackId: string) => void;
}) {
  const { colors } = theme;
  const editor = useTrackEditor(selection, onCreated);
  const tracks = useTracks();
  const trackId = editor.draft?.id ?? "";
  const openFile = useRpc(tracksOpenFileRpc);
  const open = useMutation({ mutationFn: () => openFile({ trackId }) });
  const [picked, setPicked] = useState<ItemSelection | null>(null);
  const [tab, setTab] = useState<"editor" | "yaml">("editor");
  const [adding, setAdding] = useState<number | null>(null);
  const addAnchor = useRef<View | null>(null);
  const settingsAnchor = useRef<View>(null);
  const moreAnchor = useRef<View>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const root = useRef<View>(null);
  // React focus events bubble through portals, so this sees focus in the editor's own panels, which are modals portaled out of the root.
  const focusedInPanel = useRef<unknown>(null);
  const latest = useRef(editor);
  latest.current = editor;
  saveRef.current = (after) => {
    const e = latest.current;
    if (e.errors.length > 0 || e.base?.fileError) return false;
    e.save(after);
    return true;
  };
  // Closing or reloading the window would drop the draft without a word.
  useEffect(() => onBeforeUnload(() => latest.current.dirty), []);
  useEffect(() => onDirtyChange(editor.dirty), [editor.dirty, onDirtyChange]);
  useEffect(() => onNameChange(editor.draft?.name ?? null), [editor.draft?.name, onNameChange]);

  // ⌘S saves the track from anywhere in the editor; Esc leaves a text field (decision 41).
  useEffect(() => {
    if (!caps.web) return;
    return onDocumentKeyDown((event) => {
      const mod = event.metaKey || event.ctrlKey;
      const focused = activeElement() as { tagName?: string; blur?: () => void; closest?: (s: string) => unknown } | null;
      const inside = !focused || focused.tagName === "BODY" || focused === focusedInPanel.current || !!asElement(root.current)?.contains?.(focused);
      if (!inside) return;
      if (mod && !event.altKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        const e = latest.current;
        if (e.dirty && e.errors.length === 0 && !e.base?.fileError) e.save();
      } else if (event.key === "Escape" && (focused?.tagName === "TEXTAREA" || focused?.tagName === "INPUT")) {
        event.preventDefault();
        focused.blur?.();
      }
    });
  }, [caps.web]);

  const { base, draft } = editor;
  if (!base || !draft) {
    return (
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.md, padding: SPACE.lg }}>{nav}</View>
        <View style={{ padding: SPACE.xxl }}>
          {editor.query.isPending ? <Text style={{ color: colors.foregroundMuted }}>Loading…</Text> : null}
          <ErrorText theme={theme} error={editor.query.error} />
        </View>
      </View>
    );
  }
  const readOnly = !!base.fileError;
  const current = keepSelection(draft, picked ?? firstSelection(draft));
  const forStep = (id: string) => editor.problems.filter((p) => p.stepId === id);
  const problemSteps = new Set(editor.errors.flatMap((p) => (p.stepId ? [p.stepId] : [])));
  const template = tracks.templates.find((t) => t.id === base.template?.id);
  const targets = editor.pending?.action === "reset" && template ? template.steps : [BACKLOG, ...draft.steps, DONE];
  // Only a file with its template's id goes back to the template whole: deleting another file would delete its track.
  // A new track's draft has no file to delete yet.
  const resettable = base.source === "customized" && base.template?.id === draft.id && !readOnly && !editor.isNew;
  // A cleared key prefix saves no key; only a file with its template's id gets the template's key back on load.
  const templateKey = template?.id === draft.id ? template.key : undefined;
  const prefix = keyPrefix(draft.id, { key: draft.key ?? templateKey });
  const keyTakenBy = tracks.list().find((t) => t.id !== draft.id && keyPrefix(t.id, t) === prefix)?.name;
  const others = tracks.list().filter((t) => t.id !== draft.id);
  // The server refuses to delete your last track; a new track's draft has nothing to delete yet.
  const deletable = !editor.isNew && others.length > 0;
  const canOpen = !!base.file && caps.canOpenFiles;
  // Track settings' own fields show their problems; what no control owns shows under them.
  const settingsProblems = editor.problems.filter((p) => problemPlace(p, draft).kind === "settings");
  const unowned = settingsProblems.filter((p) => p.stepId !== undefined || !["name", "key", "description"].includes(p.field ?? ""));
  const settingsError = settingsProblems.some((p) => p.severity === "error");
  const set = (update: (draft: TrackDraft) => TrackDraft) => editor.setDraft(update);
  const select = (stepId: string) => setPicked(defaultItem(draft, stepId));
  const goTo = (p: (typeof editor.errors)[number]) => {
    const to = selectionFor(problemPlace(p, draft), draft);
    if (to === "settings") return setShowSettings(true);
    setTab("editor");
    setPicked(to);
  };
  const note = [
    draft.workspace === "main" ? "Main checkout" : "New worktree",
    ...(base.template ? [`based on ${base.template.name}`] : []),
    editor.isNew ? "New, not saved" : base.source === "builtin" ? "Built-in, no file yet" : "Yours",
  ].join(" · ");
  const banner = [...(readOnly ? [`${base.file} didn't load, so this shows the built-in, read-only. Fix the file by hand: ${base.fileError}`] : []), open.error, editor.saveError].filter(Boolean);
  const showSaveBar = !readOnly && (editor.dirty || editor.isNew || editor.errors.length > 0);

  return (
    <View ref={root} style={{ flex: 1 }} onFocus={(e) => (focusedInPanel.current = e.target)}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACE.md, paddingHorizontal: SPACE.lg, paddingVertical: SPACE.md, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        {nav}
        <Text style={{ color: colors.foreground, fontSize: TYPE.small, fontWeight: WEIGHT.semibold, paddingHorizontal: SPACE.sm, borderRadius: 10, backgroundColor: colors.surface2 }}>{prefix}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{note}</Text>
        <View style={{ flex: 1 }} />
        <View ref={settingsAnchor}>
          <Button theme={theme} label={settingsError ? "Track settings !" : "Track settings"} hint={settingsError ? "Track settings, with problems" : "Track settings"} onPress={() => setShowSettings(true)} />
        </View>
        <View role="tablist" style={{ flexDirection: "row", gap: SPACE.xs }}>
          <Tab theme={theme} label="Editor" selected={tab === "editor"} onPress={() => setTab("editor")} />
          <Tab theme={theme} label="YAML" selected={tab === "yaml"} onPress={() => setTab("yaml")} />
        </View>
        {canOpen || resettable || deletable ? (
          <View ref={moreAnchor}>
            <IconButton theme={theme} icon="Ellipsis" hint="More track actions" aria-haspopup="menu" onPress={() => setShowMore(true)} />
          </View>
        ) : null}
      </View>
      {banner.length ? (
        <View accessibilityRole="alert" style={{ gap: SPACE.xs, paddingHorizontal: SPACE.lg, paddingVertical: SPACE.sm, borderBottomWidth: 1, borderBottomColor: colors.statusDanger, backgroundColor: colors.surface1 }}>
          {banner.map((error, i) => (
            <ErrorText key={i} theme={theme} error={error} />
          ))}
        </View>
      ) : null}

      {tab === "yaml" ? (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: SPACE.xxl, gap: SPACE.sm, paddingBottom: SAVE_BAR_ROOM }}>
          <YamlTab theme={theme} draft={draft} file={base.file} dir={editor.dir} copyOf={editor.copyOf} />
        </ScrollView>
      ) : (
        <>
          <View style={{ borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <FlowBand
              theme={theme}
              draft={draft}
              selected={current.stepId}
              onSelect={select}
              problemSteps={problemSteps}
              readOnly={readOnly}
              onAdd={(index, anchor) => {
                addAnchor.current = anchor;
                setAdding(index);
              }}
              onMove={(id, delta) => set((d) => moveStep(d, id, delta))}
              onRemove={(id) => set((d) => removeStep(d, id))}
            />
          </View>
          <View style={{ flex: 1, flexDirection: "row" }}>
            <ScrollView style={{ width: PANEL_WIDTH, flexGrow: 0, flexShrink: 0, borderRightWidth: 1, borderRightColor: colors.border }} contentContainerStyle={{ padding: SPACE.lg, paddingBottom: SAVE_BAR_ROOM }}>
              <ParametersPanel theme={theme} draft={draft} selection={current} problems={forStep(current.stepId)} templatePrompt={base.templatePrompts[current.stepId]} readOnly={readOnly} onChange={set} />
            </ScrollView>
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: SPACE.lg, gap: SPACE.lg, paddingBottom: SAVE_BAR_ROOM }}>
              <RunOrder
                theme={theme}
                draft={draft}
                stepId={current.stepId}
                selected={current.item}
                onSelect={(item) => setPicked({ stepId: current.stepId, item })}
                problems={forStep(current.stepId)}
                templateHooks={base.templateHooks[current.stepId] ?? []}
                readOnly={readOnly}
                onChange={(next, item) => {
                  set(() => next);
                  if (item) setPicked({ stepId: current.stepId, item });
                }}
              />
              <ItemBody theme={theme} caps={caps} base={base} draft={draft} selection={current} problems={forStep(current.stepId)} readOnly={readOnly} onChange={set} />
            </ScrollView>
          </View>
        </>
      )}

      {showSaveBar ? <SaveBar theme={theme} editor={editor} draft={draft} onGoTo={goTo} /> : null}

      {showSettings ? (
        <DialogPanel theme={theme} label="Track settings" anchor={settingsAnchor} width={520} onClose={() => setShowSettings(false)}>
          <TrackSettings
            theme={theme}
            base={base}
            draft={draft}
            problems={editor.problems}
            readOnly={readOnly}
            isNew={editor.isNew}
            keyTakenBy={keyTakenBy}
            templateKey={templateKey}
            onRename={editor.rename}
            onChange={set}
            unowned={unowned}
          />
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>
            {base.file ? `${editor.dir}/${base.file}` : editor.isNew ? `${editor.dir} · new track, not saved yet: Save creates ${draft.id}.yaml` : `${editor.dir} · built-in, no file yet: saving a change creates ${draft.id}.yaml`}
          </Text>
        </DialogPanel>
      ) : null}
      {showMore ? (
        <Menu theme={theme} label="More track actions" anchor={moreAnchor} align="end" onClose={() => setShowMore(false)}>
          {canOpen ? (
            <MenuItem
              theme={theme}
              icon="FileText"
              label="Open file"
              onPress={() => {
                setShowMore(false);
                open.mutate();
              }}
            />
          ) : null}
          {resettable ? (
            <MenuItem
              theme={theme}
              icon="RotateCcw"
              label="Reset to template"
              disabled={editor.saving}
              onPress={() => {
                setShowMore(false);
                if (editor.dirty) setConfirmReset(true);
                else editor.reset();
              }}
            />
          ) : null}
          {deletable ? (
            <MenuItem
              theme={theme}
              icon="Trash2"
              danger
              label="Delete track…"
              disabled={editor.saving}
              onPress={() => {
                setShowMore(false);
                setConfirmDelete(true);
              }}
            />
          ) : null}
        </Menu>
      ) : null}
      {adding !== null ? (
        <DialogPanel theme={theme} label="Add a step" anchor={addAnchor} width={320} onClose={() => setAdding(null)}>
          <AddStep
            theme={theme}
            after={adding === 0 ? "Backlog" : (draft.steps[adding - 1]?.name ?? "Backlog")}
            onAdd={(name, kind) => {
              const next = addStep(draft, adding, name, kind);
              set(() => next);
              setPicked({ stepId: next.steps[adding]!.id, item: "own" });
              setAdding(null);
            }}
            onCancel={() => setAdding(null)}
          />
        </DialogPanel>
      ) : null}
      {confirmReset ? (
        <DialogPanel theme={theme} label="Reset to template" width={400} onClose={() => setConfirmReset(false)}>
          <Text style={{ color: colors.foreground }}>This track has unsaved changes. Resetting to the template discards them.</Text>
          <View style={{ flexDirection: "row", gap: SPACE.sm }}>
            <Button
              theme={theme}
              kind="danger"
              label="Discard and reset"
              onPress={() => {
                setConfirmReset(false);
                editor.reset();
              }}
            />
            <Button theme={theme} label="Keep editing" onPress={() => setConfirmReset(false)} />
          </View>
        </DialogPanel>
      ) : null}
      {confirmDelete ? (
        <DialogPanel theme={theme} label="Delete track" onClose={() => setConfirmDelete(false)}>
          <DeleteTrackDialog theme={theme} base={base} others={others} dirty={editor.dirty} onDeleted={onDeleted} onCancel={() => setConfirmDelete(false)} />
        </DialogPanel>
      ) : null}
      {editor.conflict ? (
        <DialogPanel theme={theme} label="File changed on disk" width={400} onClose={editor.keepMine}>
          <Text style={{ color: colors.foreground }}>The track file changed on disk while you were editing.</Text>
          <View style={{ flexDirection: "row", gap: SPACE.sm }}>
            <Button theme={theme} label="Keep mine" onPress={editor.keepMine} />
            <Button theme={theme} label="Discard mine" onPress={editor.discard} />
          </View>
        </DialogPanel>
      ) : null}
      {editor.pending ? (
        <DialogPanel theme={theme} label={editor.pending.stranded.length ? "Where the tasks go" : "Save the track"} onClose={editor.cancelTargets}>
          <SaveDialog
            key={editor.pending.action + editor.pending.stranded.map((s) => s.stepId).join()}
            theme={theme}
            pending={editor.pending}
            targets={targets}
            busy={editor.saving}
            onConfirm={editor.confirmTargets}
            onCancel={editor.cancelTargets}
          />
        </DialogPanel>
      ) : null}
    </View>
  );
}

/**
 * The save bar (CONTEXT.md): floats at the bottom while there are unsaved changes, and on a new track
 * until it's saved. Discard, the problems to fix (a menu that selects where each one is), and Save ⌘S.
 */
function SaveBar({ theme, editor, draft, onGoTo }: { theme: PluginTheme; editor: ReturnType<typeof useTrackEditor>; draft: TrackDraft; onGoTo: (problem: (typeof editor.errors)[number]) => void }) {
  const { colors } = theme;
  const anchor = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const count = editor.errors.length;
  const label = count === 1 ? "1 problem to fix" : `${count} problems to fix`;
  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, bottom: SPACE.lg, alignItems: "center" }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: SPACE.md,
          paddingHorizontal: SPACE.lg,
          paddingVertical: SPACE.sm,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
          shadowColor: "#000",
          shadowOpacity: 0.3,
          shadowRadius: 16,
          shadowOffset: { width: 0, height: 6 },
        }}
      >
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{editor.isNew ? "New track, not saved yet" : editor.dirty ? "Unsaved changes" : "Nothing to save"}</Text>
        {editor.dirty && !editor.isNew ? <Button theme={theme} kind="quiet" label="Discard" hint="Discard changes" disabled={editor.saving} onPress={editor.discard} /> : null}
        {count > 0 ? (
          <View ref={anchor}>
            <Pressable accessibilityRole="button" accessibilityLabel={label} aria-haspopup="menu" onPress={() => setOpen(true)}>
              <Text style={{ color: colors.statusDanger, fontSize: TYPE.meta, textDecorationLine: "underline" }}>{label}</Text>
            </Pressable>
          </View>
        ) : null}
        <Button theme={theme} kind="primary" label={editor.saving ? "Saving…" : "Save ⌘S"} hint={editor.saving ? "Saving…" : "Save"} disabled={!editor.dirty || count > 0 || editor.saving} onPress={() => editor.save()} />
      </View>
      {open ? (
        <Menu theme={theme} label="Problems to fix" anchor={anchor} above width={420} onClose={() => setOpen(false)}>
          {editor.errors.map((p, i) => (
            <MenuItem
              key={i}
              theme={theme}
              label={`${problemPlace(p, draft).label}: ${p.message}`}
              onPress={() => {
                setOpen(false);
                onGoTo(p);
              }}
            />
          ))}
        </Menu>
      ) : null}
    </View>
  );
}

/** New track: a name and where the track starts. The server makes the draft; nothing is written before Save (decision 55). */
function NewTrackForm({ theme, onCreate, onCancel }: { theme: PluginTheme; onCreate: (fresh: FreshTrack) => void; onCancel: () => void }) {
  const { colors } = theme;
  const tracks = useTracks();
  const newTrack = useRpc(tracksNewRpc);
  const [name, setName] = useState("");
  const [from, setFrom] = useState<NewTrackFrom>({ kind: "blank" });
  const create = useMutation({ mutationFn: () => newTrack({ name: name.trim(), from }), onSuccess: (made) => onCreate({ ...made, ...(from.kind === "copy" ? { copyOf: from.trackId } : {}) }) });
  const value = from.kind === "blank" ? "blank" : from.kind === "template" ? `template:${from.templateId}` : `copy:${from.trackId}`;
  const pick = (v: string) => {
    const [kind, id = ""] = v.split(":");
    setFrom(kind === "template" ? { kind, templateId: id } : kind === "copy" ? { kind, trackId: id } : { kind: "blank" });
  };
  const label = (text: string) => <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{text}</Text>;
  return (
    <View style={{ gap: SPACE.sm }}>
      <Text style={{ color: colors.foreground, fontSize: TYPE.title, fontWeight: WEIGHT.semibold }}>New track</Text>
      <TextField theme={theme} label="New track name" value={name} placeholder="Docs" onChange={setName} />
      {label("Start blank")}
      <Choice theme={theme} options={[{ value: "blank", label: "Blank" }]} value={value} onChange={pick} />
      {label("From a template")}
      <Choice theme={theme} options={tracks.templates.map((t) => ({ value: `template:${t.id}`, label: t.name, description: t.description }))} value={value} onChange={pick} />
      {label("As a copy of one of your tracks")}
      <Choice theme={theme} options={tracks.list().map((t) => ({ value: `copy:${t.id}`, label: `Copy of ${t.name}` }))} value={value} onChange={pick} />
      <ErrorText theme={theme} error={create.error} />
      <View style={{ flexDirection: "row", gap: SPACE.sm }}>
        <Button theme={theme} kind="primary" label="Create draft" disabled={!name.trim() || create.isPending} onPress={() => create.mutate()} />
        <Button theme={theme} label="Cancel" onPress={onCancel} />
      </View>
    </View>
  );
}

/** "+" on an arrow of the flow band: a name, then an agent, a script or a human step. Its step id comes from the name. */
function AddStep({ theme, after, onAdd, onCancel }: { theme: PluginTheme; after: string; onAdd: (name: string, kind: "agent" | "human" | "script") => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"agent" | "human" | "script">("agent");
  return (
    <View style={{ gap: SPACE.sm }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>New step after {after}</Text>
      <TextField theme={theme} label="New step name" value={name} placeholder="Security review" onChange={setName} />
      <Choice
        theme={theme}
        options={[
          { value: "agent", label: "Agent" },
          { value: "script", label: "Script" },
          { value: "human", label: "You (a human step)" },
        ]}
        value={kind}
        onChange={setKind}
      />
      <View style={{ flexDirection: "row", gap: SPACE.sm }}>
        <Button theme={theme} kind="primary" label="Add step" disabled={!name.trim()} onPress={() => onAdd(name.trim(), kind)} />
        <Button theme={theme} label="Cancel" onPress={onCancel} />
      </View>
    </View>
  );
}
