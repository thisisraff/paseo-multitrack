import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { tracksDeleteRpc } from "../../shared/rpc.ts";
import { DEFAULT_TRACK_ID, type Track } from "../../shared/tracks.ts";
import { useRefreshAll } from "../hooks.ts";
import { Button, Chip, ErrorText, SPACE, TYPE, WEIGHT } from "../ui.tsx";
import type { Definition } from "./useTrackEditor.ts";

/**
 * Delete track (decision 55): every task moves to the track you pick, and the track's running
 * agents stop. The counts come from the definition, so they're what the server saw last.
 */
export function DeleteTrackDialog({
  theme,
  base,
  others,
  dirty,
  onDeleted,
  onCancel,
}: {
  theme: PluginTheme;
  base: Definition;
  /** The tracks that can take the tasks: every track but this one. */
  others: readonly Track[];
  dirty: boolean;
  onDeleted: (targetTrackId: string) => void;
  onCancel: () => void;
}) {
  const { colors } = theme;
  const remove = useRpc(tracksDeleteRpc);
  const refresh = useRefreshAll();
  const [target, setTarget] = useState(others.find((t) => t.id === DEFAULT_TRACK_ID)?.id ?? others[0]?.id ?? "");
  const [conflict, setConflict] = useState(false);
  const mutation = useMutation({
    mutationFn: () => remove({ trackId: base.draft.id, token: base.token, targetTrackId: target }),
    onSuccess: (result) => {
      if ("conflict" in result) return setConflict(true);
      refresh();
      onDeleted(target);
    },
  });
  const tasks = Object.values(base.taskCounts).reduce((a, b) => a + b, 0);
  const targetName = others.find((t) => t.id === target)?.name ?? target;
  const name = base.draft.name || base.draft.id;
  return (
    <View style={{ gap: SPACE.md }}>
      <Text style={{ color: colors.foreground, fontWeight: WEIGHT.semibold }}>Delete {name}?</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>Its tasks move to</Text>
      <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
        {others.map((t) => (
          <Chip key={t.id} theme={theme} radio label={`Move to ${t.name}`} selected={t.id === target} onPress={() => setTarget(t.id)} />
        ))}
      </View>
      <Text style={{ color: colors.foreground, fontSize: TYPE.row }}>
        {tasks === 0
          ? `${name} has no tasks.`
          : `${tasks} ${tasks === 1 ? "task moves" : "tasks move"} to ${targetName}, into the step with the same id or else Backlog. Done tasks stay Done.`}
      </Text>
      {base.runningAgents > 0 ? (
        <Text style={{ color: colors.statusWarning, fontSize: TYPE.row }}>{`${base.runningAgents} running ${base.runningAgents === 1 ? "agent" : "agents"} on them ${base.runningAgents === 1 ? "is" : "are"} stopped.`}</Text>
      ) : null}
      {dirty ? <Text style={{ color: colors.statusWarning, fontSize: TYPE.row }}>This track's unsaved changes are discarded.</Text> : null}
      {base.template ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>The {base.template.name} template stays: New track can add a track from it again.</Text> : null}
      {conflict ? <ErrorText theme={theme} error="The track file changed on disk. Check the track, then delete it again." /> : null}
      <ErrorText theme={theme} error={mutation.error} />
      <View style={{ flexDirection: "row", gap: SPACE.sm }}>
        <Button theme={theme} kind="danger" label={mutation.isPending ? "Deleting…" : `Delete ${name}`} disabled={!target || mutation.isPending} onPress={() => mutation.mutate()} />
        <Button theme={theme} label="Cancel" onPress={onCancel} />
      </View>
    </View>
  );
}
