import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { taskToggleCheckboxRpc, type AttachmentOwner, type AttachmentView, type TaskView } from "../../shared/rpc.ts";
import { timeAgo } from "../../shared/time.ts";
import { useRefreshAll } from "../hooks.ts";
import { Markdown, type DocFiles } from "../markdown/Markdown.tsx";
import type { Caps } from "../platform.ts";
import { Button, ConfirmStrip, ErrorText, SubViewHeader, inputStyle, LinkButton, SectionTitle, SPACE, TYPE, WEIGHT } from "../ui.tsx";
import { activeElement, asElement, hasTextSelection, onDocumentKeyDown } from "../web.ts";
import { AttachmentList, useOpenAttachment } from "./AttachmentList.tsx";
import { useDefinitionDraft, type DefinitionDraft } from "./draft.ts";
import { History, authorLabel } from "./History.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";

/**
 * The task's document: its Definition rendered (checkboxes tick and save), its attachments, and
 * Edit · History. A click on the rendered definition opens the editor too.
 */
export function DefinitionSection({
  task,
  files,
  theme,
  caps,
  startEditing = false,
  onEditingChange,
  attachments = true,
  subView,
}: {
  task: TaskView;
  files: readonly AttachmentView[];
  theme: PluginTheme;
  caps: Caps;
  startEditing?: boolean;
  onEditingChange?: (editing: boolean) => void;
  /** Its own attachment list; off in the panel's Definition sub-view, whose page lists them once. */
  attachments?: boolean;
  /** The task page's Definition sub-view: the editor under a `‹ KEY` header with History, whose back is Cancel. */
  subView?: { back: string };
}) {
  const { colors } = theme;
  const owner: AttachmentOwner = { kind: "task", id: task.id };
  const draft = useDefinitionDraft(task);
  const refresh = useRefreshAll();
  const open = useOpenAttachment(owner);
  const toggle = useRpc(taskToggleCheckboxRpc);
  const [history, setHistory] = useState<{ versionId?: number } | null>(null);
  const [toggleNote, setToggleNote] = useState<string | null>(null);
  const docFiles: DocFiles = { owner, list: files, onOpen: caps.canOpenFiles ? (name) => open.mutate(name) : undefined, playVideo: caps.canPlayVideo };

  const toggling = useMutation({
    mutationFn: (index: number) => toggle({ id: task.id, baseVersionId: task.versionId, index }),
    onSuccess: (result) => {
      setToggleNote("conflict" in result ? `The definition just changed (${authorLabel(result.conflict.version.author)}); try again.` : null);
      // Returned so the mutation stays pending, and the boxes disabled, until the refetched task
      // carries the new version: ticking on the old one would be a false conflict.
      return refresh();
    },
  });

  const started = useRef(false);
  useEffect(() => {
    if (startEditing && !started.current) {
      started.current = true;
      draft.start();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startEditing]);
  useEffect(() => onEditingChange?.(draft.editing), [draft.editing, onEditingChange]);

  // The sub-view scrolls, so there's nothing to fill: its text box grows with the text, like the preview, until Save would leave the screen.
  if (draft.editing) {
    return <Editing task={task} draft={draft} files={files} owner={owner} theme={theme} caps={caps} fill={!subView} attachments={attachments} onViewTheirs={(versionId) => setHistory({ versionId })} history={history} onCloseHistory={() => setHistory(null)} onToggleHistory={() => setHistory(history ? null : {})} subView={subView} docFiles={docFiles} />;
  }

  const empty = !task.description.trim();
  const rendered = empty ? (
    <Text style={{ color: colors.foregroundMuted }}>No definition yet.</Text>
  ) : (
    <Markdown
      source={task.description}
      theme={theme}
      files={docFiles}
      onToggleTask={toggling.isPending ? undefined : (index) => toggling.mutate(index)}
    />
  );

  return (
    <View style={{ gap: SPACE.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.md, flexWrap: "wrap" }}>
        <View style={{ flex: 1 }}><SectionTitle theme={theme} title="Definition" /></View>
        <LinkButton theme={theme} label="Edit" hint="Edit the title and definition" onPress={draft.start} />
        <LinkButton theme={theme} label={history ? "Hide history" : "History"} hint="Earlier versions" onPress={() => setHistory(history ? null : {})} />
      </View>
      {task.versionId > 0 && !empty ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>
          Last edited by {authorLabel(task.definitionAuthor)} · {timeAgo(task.definitionAt)}
        </Text>
      ) : null}
      {/* Checkboxes, links and attachment chips inside claim their own press, so only a click on the text lands here; one that ends a text selection is a copy, not an edit. */}
      {empty ? rendered : <Pressable onPress={() => hasTextSelection() || draft.start()}>{rendered}</Pressable>}
      {empty ? (
        <View style={{ flexDirection: "row" }}>
          <Button theme={theme} label="Write the definition" onPress={draft.start} />
        </View>
      ) : null}
      {toggleNote ? <Text style={{ color: colors.statusWarning, fontSize: TYPE.meta }}>{toggleNote}</Text> : null}
      <ErrorText theme={theme} error={toggling.error ?? open.error} />
      {history ? <History task={task} theme={theme} files={docFiles} initialVersionId={history.versionId} onClose={() => setHistory(null)} /> : null}
      {attachments ? <AttachmentList owner={owner} files={files} theme={theme} caps={caps} /> : null}
    </View>
  );
}

function Editing({
  task,
  draft,
  files,
  owner,
  theme,
  caps,
  fill,
  attachments,
  onViewTheirs,
  history,
  onCloseHistory,
  onToggleHistory,
  subView,
  docFiles,
}: {
  task: TaskView;
  draft: DefinitionDraft;
  files: readonly AttachmentView[];
  owner: AttachmentOwner;
  theme: PluginTheme;
  caps: Caps;
  fill: boolean;
  attachments: boolean;
  onViewTheirs: (versionId: number) => void;
  history: { versionId?: number } | null;
  onCloseHistory: () => void;
  onToggleHistory: () => void;
  subView?: { back: string };
  docFiles: DocFiles;
}) {
  const { colors } = theme;
  const root = useRef<View>(null);

  // ⌘S / Ctrl+S saves and Esc cancels while focus is in this editor (or nowhere in particular).
  useEffect(() => {
    if (!caps.web) return;
    return onDocumentKeyDown((event) => {
      const mod = event.metaKey || event.ctrlKey;
      const isSave = mod && !event.altKey && event.key.toLowerCase() === "s";
      if (!isSave && event.key !== "Escape") return;
      const focused = activeElement();
      const here = asElement(root.current);
      const inside = !focused || (focused as { tagName?: string }).tagName === "BODY" || !!here?.contains?.(focused);
      if (!inside) return;
      event.preventDefault();
      event.stopPropagation();
      if (isSave) {
        if (!draft.live.current.saving) draft.live.current.save();
      } else draft.live.current.cancel();
    });
  }, [caps.web, draft.live]);

  const actions = (
    <View style={{ flexDirection: "row", gap: SPACE.sm, alignItems: "center" }}>
      <Button
        theme={theme}
        kind="primary"
        label={draft.saving ? "Saving…" : draft.uploading ? "Uploading…" : "Save"}
        disabled={draft.saving || draft.uploading || !draft.title.trim()}
        onPress={draft.save}
      />
      <Button theme={theme} label="Cancel" onPress={draft.cancel} />
      {draft.dirty ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>Unsaved changes</Text> : null}
    </View>
  );
  const topBar = caps.compact && !subView;
  // The sub-view's Save spans the form, Cancel quiet under it, as its one filled button at its end.
  const subViewActions = (
    <View style={{ gap: SPACE.xs }}>
      <Button
        theme={theme}
        kind="primary"
        fullWidth
        label="Save"
        pending={draft.saving ? "Saving…" : draft.uploading ? "Uploading…" : undefined}
        disabled={!draft.title.trim()}
        onPress={draft.save}
      />
      <Button theme={theme} kind="quiet" fullWidth label="Cancel" onPress={draft.cancel} />
    </View>
  );

  return (
    <View ref={root} style={{ gap: SPACE.md, flex: fill ? 1 : undefined }}>
      {subView ? (
        // Back is Cancel here, so leaving asks before it drops the draft.
        <SubViewHeader theme={theme} back={subView.back} title="Definition" onBack={draft.cancel} right={<Button theme={theme} kind="quiet" icon="History" label={history ? "Hide history" : "History"} onPress={onToggleHistory} />} />
      ) : null}
      {topBar ? actions : null}
      <TextInput
        accessibilityLabel="Title"
        value={draft.title}
        onChangeText={draft.setTitle}
        placeholder="Title"
        placeholderTextColor={colors.foregroundMuted}
        style={[inputStyle(theme), { fontSize: TYPE.title, fontWeight: WEIGHT.semibold }]}
      />
      {draft.incoming ? (
        <View style={{ gap: SPACE.sm, padding: SPACE.md, borderRadius: 8, borderWidth: 1, borderColor: colors.statusWarning }}>
          <Text style={{ color: colors.foreground }}>
            Updated by {authorLabel(draft.incoming.author)} {timeAgo(draft.incoming.at)} while you were editing.
          </Text>
          <View style={{ flexDirection: "row", gap: SPACE.sm, flexWrap: "wrap" }}>
            <Button theme={theme} kind="primary" label="Keep mine" disabled={draft.uploading} onPress={draft.keepMine} />
            <Button theme={theme} label="Discard mine" onPress={draft.discardMine} />
            <Button theme={theme} label="View theirs" onPress={() => onViewTheirs(draft.incoming!.versionId)} />
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>Keeping yours saves it as a new version; theirs stays in History.</Text>
        </View>
      ) : null}
      {history ? <History task={task} theme={theme} files={docFiles} initialVersionId={history.versionId} onClose={onCloseHistory} /> : null}
      <MarkdownEditor
        theme={theme}
        caps={caps}
        value={draft.draft}
        onChange={draft.setDraft}
        owner={owner}
        files={files}
        placeholder="What should this achieve? Markdown works: # headings, - [ ] checklists, `code`…"
        autoFocus={!caps.compact}
        startInPreview={!!subView}
        fitInView={!!subView}
        fill={fill}
        minHeight={fill ? 320 : 220}
      />
      {draft.confirmingCancel ? (
        <ConfirmStrip
          theme={theme}
          icon="Trash2"
          question="Discard your edits?"
          consequence="Your changes to the title and definition are lost."
          verb="Discard"
          tone="destroy"
          onConfirm={draft.close}
          onCancel={() => draft.setConfirmingCancel(false)}
        />
      ) : null}
      {subView ? subViewActions : topBar ? null : actions}
      <ErrorText theme={theme} error={draft.error} />
      {caps.compact || !attachments ? null : <AttachmentList owner={owner} files={files} theme={theme} caps={caps} />}
    </View>
  );
}
