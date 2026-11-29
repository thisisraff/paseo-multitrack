import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useIsMutating, useMutation, useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";
import { refUrl, rewriteRefs } from "../shared/attachment-refs.ts";
import { attachmentListRpc, draftDiscardRpc, taskCreateRpc, type AttachmentOwner } from "../shared/rpc.ts";
import { useAcknowledge } from "./acknowledge.ts";
import { AttachmentList } from "./doc/AttachmentList.tsx";
import { MarkdownEditor } from "./doc/MarkdownEditor.tsx";
import { firstStep, isAgentStep, isScriptStep } from "../shared/tracks.ts";
import { useTracks } from "./tracks.ts";
import { ModelsEditor } from "./TaskModels.tsx";
import { queryKeys, useProjects } from "./hooks.ts";
import type { Caps } from "./platform.ts";
import { newTaskDraft, type NewTaskDraft } from "./new-task-draft.ts";
import { useUploading } from "./pending-uploads.ts";
import { Button, Checkbox, Chip, ErrorText, inputStyle, LinkButton, Section, SPACE, TYPE, WEIGHT } from "./ui.tsx";

export function NewTaskForm({
  theme,
  caps,
  draft,
  onChange,
  onCreated,
  onCancel,
  onToggleExpand,
}: {
  theme: PluginTheme;
  caps: Caps;
  /** `expanded`: full page instead of the side pane, with room for long text and a live preview beside it. */
  draft: NewTaskDraft;
  onChange: (patch: Partial<Omit<NewTaskDraft, "id" | "open">>) => void;
  /** `key`: a new task isn't on the cached board yet. With Create and start: why the task was created but didn't start. */
  onCreated: (taskId: string, result: { key: string; startError: string | null }) => void;
  onCancel: () => void;
  /** Absent where there's no side pane to grow out of (compact layouts are full-screen already). */
  onToggleExpand?: () => void;
}) {
  const create = useRpc(taskCreateRpc);
  const listFiles = useRpc(attachmentListRpc);
  const discard = useRpc(draftDiscardRpc);
  const projects = useProjects();
  // A track that merges on its own takes only tasks created for a PR, which New task can't make.
  const tracks = useTracks().list().filter((t) => !t.merges);
  const { id: draftId, title, description, append, trackId, projectPath, originTaskId, expanded, models, stepModels } = draft;
  const track = tracks.find((t) => t.id === trackId);
  // The board offers only the projects its tasks are in, so on an empty board Paseo's only project is the pick.
  const only = projects.data?.projects.length === 1 ? projects.data.projects[0]!.path : null;
  const picked = projectPath ?? only;
  const step = track && firstStep(track);
  // A script step runs its command: there's no prompt to add to.
  const script = !!step && isScriptStep(step);
  const startNow = useSyncExternalStore(newTaskDraft.subscribe, newTaskDraft.startNow);
  // A remembered tick only applies where there's a first step to start.
  const start = Boolean(step) && startNow;
  const owner: AttachmentOwner = { kind: "draft", id: draftId };
  const files = useQuery({ queryKey: queryKeys.draftFiles(draftId), queryFn: () => listFiles({ owner }) });
  const attached = files.data?.attachments ?? [];
  // Keyed per draft: a form remounted while its Create is in flight (you left and came back) can't submit it twice.
  const mutationKey = queryKeys.taskCreate(draftId);
  const acknowledge = useAcknowledge();
  const creating = useIsMutating({ mutationKey }) > 0;
  // A pick kept for a step the track no longer runs an agent in is hidden from the form, so it can't be cleared there.
  const sentStepModels = Object.fromEntries(Object.entries(stepModels ?? {}).filter(([id]) => track?.steps.some((c) => c.id === id && isAgentStep(c))));
  const mutation = useMutation({
    mutationKey,
    // The draft ends here rather than in a callback, so it ends even if the board was left meanwhile.
    mutationFn: () =>
      create({ title, description, trackId, projectPath: picked!, draftId, ...(originTaskId ? { originTaskId } : {}), ...(models ? { models } : {}), ...(Object.keys(sentStepModels).length ? { stepModels: sentStepModels } : {}), ...(start ? { start, append: (!script && append.trim()) || undefined } : {}) }).then((result) => {
        newTaskDraft.end(draftId);
        return result;
      }),
    onSuccess: ({ task, startError, startNote }) => {
      acknowledge(startNote ? `Created ${task.key} · ${startNote}` : `Created ${task.key}`);
      onCreated(task.id, { key: task.key, startError });
    },
  });
  // The server adopts the draft's files when the task is created, so wait for the ones still uploading.
  const uploading = useUploading(owner);
  const ready = title.trim().length > 0 && picked !== null && !creating && !uploading;
  // While creating or uploading the button's label says why it's off; otherwise this does.
  const missing = !title.trim() ? "Add a title to create the task." : picked === null && projects.data?.projects.length ? "Pick a project to create the task." : null;
  // The server ends the draft once Create adopts its files, so a file attached meanwhile would be
  // rejected. Hide the attach buttons, and block drops and clicks back into the editor for pasting.
  const attachCaps: Caps = creating ? { ...caps, canPickFiles: false, canPasteDrop: false } : caps;
  const cancel = () => {
    // Always: the cached file list can lag behind an upload that just finished. The server also
    // drops uploads still running to the draft.
    void discard({ draftId }).catch(() => undefined);
    newTaskDraft.end(draftId);
    onCancel();
  };

  const trackPicker = (
    <Section theme={theme} title="Track">
      <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
        {tracks.map((t) => (
          <Chip key={t.id} theme={theme} radio label={t.name} selected={t.id === trackId} onPress={() => onChange({ trackId: t.id })} />
        ))}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{track?.description}</Text>
    </Section>
  );

  return (
    <ScrollView
      contentContainerStyle={
        expanded ? { padding: SPACE.xxl, gap: SPACE.lg, width: "100%", maxWidth: 1200, alignSelf: "center" } : { padding: SPACE.lg, gap: SPACE.lg }
      }
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.md }}>
        <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: TYPE.title, fontWeight: WEIGHT.semibold }}>New task</Text>
        {onToggleExpand ? (
          <LinkButton
            theme={theme}
            label={expanded ? "Collapse" : "Expand"}
            hint={expanded ? "Back to the side pane" : "Open the form full page"}
            onPress={onToggleExpand}
          />
        ) : null}
      </View>
      <TextInput
        accessibilityLabel="Title"
        placeholder="What do you want done?"
        placeholderTextColor={theme.colors.foregroundMuted}
        value={title}
        onChangeText={(title) => onChange({ title })}
        autoFocus
        style={inputStyle(theme)}
      />
      {/* On a phone the keyboard covers the bottom half, so the track is picked right under the title. */}
      {caps.compact ? trackPicker : null}
      <View pointerEvents={creating ? "none" : "auto"} style={{ gap: SPACE.lg }}>
        <MarkdownEditor
          theme={theme}
          caps={attachCaps}
          value={description}
          onChange={(description) => onChange({ description })}
          owner={owner}
          files={attached}
          placeholder="A short description is fine. The first step will flesh it out."
          minHeight={expanded ? 420 : 160}
          sideBySide={expanded}
        />
        <AttachmentList
          owner={owner}
          files={attached}
          theme={theme}
          caps={attachCaps}
          // The server renames the file; the draft's references are only here, so rewrite them here.
          // The rename is async: rewrite the text as it is now, not as it was when it started.
          onRenamed={(from, to) => {
            const latest = newTaskDraft.current();
            if (latest?.id === draftId) onChange({ description: rewriteRefs(latest.description, (name) => (name === from ? refUrl(to) : null)) });
          }}
        />
      </View>
      {caps.compact ? null : trackPicker}
      <Section theme={theme} title="Project">
        {projects.isPending ? <Text style={{ color: theme.colors.foregroundMuted }}>Loading projects…</Text> : null}
        <ErrorText theme={theme} error={projects.error} />
        {projects.data?.projects.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted }}>No projects in Paseo yet. Add one in Paseo first, then create the task.</Text>
        ) : null}
        <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
          {projects.data?.projects.map((p) => (
            <Chip key={p.path} theme={theme} radio label={p.name} selected={p.path === picked} onPress={() => onChange({ projectPath: p.path })} />
          ))}
        </View>
        {step ? <Checkbox theme={theme} label={script ? `Run ${step.name}'s command now` : `Start ${step.name} now`} checked={start} onChange={newTaskDraft.setStartNow} /> : null}
        {start && !script ? (
          <TextInput
            accessibilityLabel="Prompt addition"
            placeholder="Optional: add to the step's prompt"
            placeholderTextColor={theme.colors.foregroundMuted}
            value={append}
            onChangeText={(append) => onChange({ append })}
            multiline
            style={[inputStyle(theme), { minHeight: 60 }]}
          />
        ) : null}
      </Section>
      {/* The task-wide agent settings and the picked track's step ones; the task page changes them afterwards. */}
      <Section theme={theme} title="Models">
        <ModelsEditor
          theme={theme}
          steps={track?.steps.filter(isAgentStep) ?? []}
          models={{ all: models, steps: stepModels }}
          // No task yet to ask the server what a step would use: only the form's own picks are known here.
          uses={(step) => stepModels?.[step.id] ?? models}
          onChange={(step, settings) => {
            if (step === null) return onChange({ models: settings });
            const { [step]: _cleared, ...rest } = stepModels ?? {};
            onChange({ stepModels: settings ? { ...rest, [step]: settings } : rest });
          }}
        />
      </Section>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
        <Button
          theme={theme}
          kind="primary"
          label={creating ? (start ? "Starting…" : "Creating…") : uploading ? "Uploading…" : start ? "Create and start" : "Create task"}
          disabled={!ready}
          onPress={() => mutation.mutate()}
        />
        <Button theme={theme} label="Cancel" disabled={creating} onPress={cancel} />
      </View>
      {missing ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{missing}</Text> : null}
      <ErrorText theme={theme} error={mutation.error} />
    </ScrollView>
  );
}
