import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Text, View } from "react-native";
import { Button, Checkbox, Chip, SPACE, TYPE, WEIGHT } from "../ui.tsx";
import type { PendingTargets } from "./useTrackEditor.ts";

/**
 * Where the tasks of removed steps go (decision 40), and a line when the save turns on merging on its own. Each stranded step, with its task count,
 * needs a target before the save goes ahead. Tasks move like a manual move without automation.
 */
export function SaveDialog({
  theme,
  pending,
  targets,
  busy,
  onConfirm,
  onCancel,
}: {
  theme: PluginTheme;
  pending: PendingTargets;
  /** The steps the track will have. */
  targets: readonly { id: string; name: string }[];
  busy: boolean;
  onConfirm: (moves: { from: string; to: string }[], stopRunning: boolean) => void;
  onCancel: () => void;
}) {
  const { colors } = theme;
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [stopRunning, setStopRunning] = useState(true);
  const ready = pending.stranded.every((s) => chosen[s.stepId]);
  const moving = pending.stranded.length > 0;
  return (
    <View style={{ gap: SPACE.md }}>
      {pending.turnsOnMerging ? (
        <Text style={{ color: colors.foreground, fontWeight: WEIGHT.semibold }}>This save turns on merging PRs on its own: merge steps merge the task's PR with nobody looking once its checks pass.</Text>
      ) : null}
      {moving ? (
        <Text style={{ color: colors.foreground, fontWeight: WEIGHT.semibold }}>
          {pending.action === "save" ? "This save removes steps that hold tasks." : "Resetting removes steps that hold tasks."} Where should they go?
        </Text>
      ) : null}
      {pending.stranded.map((s) => (
        <View key={s.stepId} style={{ gap: SPACE.sm }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>
            {s.stepId}: {s.count} {s.count === 1 ? "task" : "tasks"} → move to
          </Text>
          <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
            {targets.map((t) => (
              <Chip
                key={t.id}
                theme={theme}
                radio
                label={`${s.stepId} → ${t.name}`}
                selected={chosen[s.stepId] === t.id}
                onPress={() => setChosen((c) => ({ ...c, [s.stepId]: t.id }))}
              />
            ))}
          </View>
        </View>
      ))}
      {moving ? (
        <>
          <Checkbox theme={theme} label="Stop running agents in those steps" checked={stopRunning} onChange={setStopRunning} />
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>Tasks move without starting the target step's agent, and keep their workspace.</Text>
        </>
      ) : null}
      <View style={{ flexDirection: "row", gap: SPACE.sm }}>
        <Button
          theme={theme}
          kind="primary"
          label={busy ? "Saving…" : !moving ? "Turn on merging and save" : pending.action === "save" ? "Move tasks and save" : "Move tasks and reset"}
          disabled={!ready || busy}
          onPress={() => onConfirm(pending.stranded.map((s) => ({ from: s.stepId, to: chosen[s.stepId]! })), stopRunning)}
        />
        <Button theme={theme} label="Cancel" onPress={onCancel} />
      </View>
    </View>
  );
}
