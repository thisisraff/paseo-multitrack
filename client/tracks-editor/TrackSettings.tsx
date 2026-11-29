import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import { keyRenameNotice, setMerges, setTrackField, setWorkspace, type TrackDraft } from "../../shared/track-draft.ts";
import type { TrackProblem } from "../../shared/track-schema.ts";
import { keyPrefix } from "../../shared/task-key.ts";
import { Choice, Field, Problems, TextField } from "./fields.tsx";
import type { Definition } from "./useTrackEditor.ts";
import { MERGES_EXPLAINED, SPACE, TYPE, Toggle, WEIGHT } from "../ui.tsx";
import { mergeAuthors } from "../../shared/tracks.ts";

/** The track's own settings, above its pipeline. The id is fixed once created (tasks store it). */
export function TrackSettings({
  theme,
  base,
  draft,
  problems,
  readOnly,
  isNew = false,
  keyTakenBy,
  templateKey,
  onRename,
  onChange,
  unowned,
}: {
  theme: PluginTheme;
  base: Definition;
  draft: TrackDraft;
  problems: readonly TrackProblem[];
  readOnly: boolean;
  /** A new track's draft, whose id still follows its name. */
  isNew?: boolean;
  /** Another track with the same key prefix. Prefixes may repeat: a task's number alone finds it. */
  keyTakenBy?: string;
  /** The template's key prefix, which a track without its own key gets. */
  templateKey?: string;
  onRename: (name: string) => void;
  onChange: (update: (draft: TrackDraft) => TrackDraft) => void;
  /** Errors and warnings no control owns (the track's id, template or workspace, a step the draft no longer has, an old deploy key). */
  unowned: readonly TrackProblem[];
}) {
  const at = (field: string) => problems.filter((p) => !p.stepId && p.field === field);
  const cards = Object.values(base.taskCounts).reduce((a, b) => a + b, 0);
  const prefix = keyPrefix(draft.id, { key: draft.key ?? templateKey });
  const notice = keyRenameNotice(keyPrefix(base.draft.id, { key: base.draft.key ?? templateKey }), prefix, cards, base.lastTaskNumber);
  return (
    <View style={{ gap: SPACE.md }}>
      <View style={{ flexDirection: "row", gap: SPACE.md }}>
        <View style={{ flex: 2 }}>
          <Field theme={theme} label="Name" problems={at("name")}>
            <TextField theme={theme} label="Track name" value={draft.name} disabled={readOnly} onChange={onRename} />
          </Field>
        </View>
        <View style={{ flex: 1 }}>
          <Field theme={theme} label="Key prefix" problems={at("key")}>
            <TextField
              theme={theme}
              label="Key prefix"
              value={draft.key ?? ""}
              placeholder={keyPrefix(draft.id, { key: templateKey })}
              disabled={readOnly}
              onChange={(key) => onChange((d) => setTrackField(d, "key", key.trim() ? key.trim().toUpperCase() : undefined))}
            />
          </Field>
        </View>
        <View style={{ flex: 1 }}>
          <Field theme={theme} label="Track id">
            <Text style={{ color: theme.colors.foreground, fontSize: TYPE.row, paddingVertical: SPACE.sm }}>{isNew ? `${draft.id} (fixed once saved)` : draft.id}</Text>
          </Field>
        </View>
      </View>
      {notice ? <Text style={{ color: theme.colors.statusWarning, fontSize: TYPE.meta }}>{notice}</Text> : null}
      {keyTakenBy ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: TYPE.meta }}>
          {keyTakenBy} also uses the key prefix {prefix}. You can keep it: task numbers are unique, so a key still finds its task.
        </Text>
      ) : null}
      <Field theme={theme} label="Description" problems={at("description")}>
        <TextField theme={theme} label="Track description" value={draft.description} disabled={readOnly} onChange={(text) => onChange((d) => setTrackField(d, "description", text))} />
      </Field>
      <Field theme={theme} label="Workspace">
        <Choice
          theme={theme}
          disabled={readOnly}
          options={[
            { value: "worktree", label: "New worktree" },
            { value: "main", label: "Main checkout" },
          ]}
          value={draft.workspace}
          onChange={(workspace) => onChange((d) => setWorkspace(d, workspace))}
        />
      </Field>
      {/* Set apart like GitHub's danger zone: turning it on lets merge steps merge PRs with nobody looking. */}
      <View style={{ gap: SPACE.xs }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>Danger zone</Text>
        <View style={{ gap: SPACE.xs, padding: SPACE.md, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.statusDanger }}>
          <Toggle theme={theme} danger label="Merges PRs on its own" checked={!!draft.merges} disabled={readOnly} onChange={(on) => onChange((d) => setMerges(d, on))} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{MERGES_EXPLAINED}</Text>
          {draft.merges ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{mergesWhose(draft)}</Text> : null}
        </View>
      </View>
      <Problems theme={theme} problems={unowned} />
    </View>
  );
}

/** The author list is edited in the YAML only, so Track settings just says what it is. */
function mergesWhose(draft: TrackDraft): string {
  const authors = mergeAuthors(draft);
  return authors ? `Merges only PRs by ${authors.join(", ")}.` : "Merges any PR a task on this track holds. List authors in the YAML to limit it.";
}
