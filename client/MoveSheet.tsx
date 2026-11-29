import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useIsMutating, useMutation } from "@tanstack/react-query";
import { Pressable, ScrollView, Text, View } from "react-native";
import { primaryAction, type PrimaryAction } from "../shared/primary-action.ts";
import { taskCompleteStepRpc, type TaskView } from "../shared/rpc.ts";
import { findStep } from "../shared/tracks.ts";
import { ownMove, useAcknowledge } from "./acknowledge.ts";
import { openTaskSession, type Navigation } from "./host.ts";
import { stepChangeKey, useApprove, useDeployInfo, useLeaveCleanedUpWorkspace, useRefreshAll, useTaskDetail } from "./hooks.ts";
import { MoveTo } from "./MoveTo.tsx";
import { ArchiveTask } from "./task-sections.tsx";
import { useTracks } from "./tracks.ts";
import { Button, ErrorText, Section, SPACE, TYPE, WEIGHT } from "./ui.tsx";
import { Dialog, type Rect } from "./popover.tsx";

/**
 * A card's menu, and the compact board's way to move a card without dragging (decision 31): a bottom
 * sheet with the step's main action on top, then the step picker: pick a step, then Move to it,
 * then Open session and Archive. A `Dialog` (decision 78) drawn over `frame`, the board's place in the window, so
 * only the board is dimmed; without one, over the whole window.
 */
export function MoveSheet({
  taskId,
  theme,
  navigation,
  compact = true,
  frame,
  onClose,
}: {
  taskId: string;
  theme: PluginTheme;
  navigation?: Navigation;
  compact?: boolean;
  frame?: Rect;
  onClose: () => void;
}) {
  const { colors } = theme;
  // The board's copy of the task is enough to show it, but the sheet needs the task's sessions to
  // know whether an agent runs in its step, so it polls the task while it's open.
  const detail = useTaskDetail(taskId);
  const refresh = useRefreshAll();
  const tracks = useTracks();
  const task = detail.data?.task;
  const track = task && tracks.find(task.trackId);
  const inDeploy = !!track && !!task && !!findStep(track, task.stepId)?.deploy;
  const deployInfo = useDeployInfo(taskId, inDeploy);
  // In Deploy, the main action depends on the project's recipe: none until it's known, so a Done
  // that would skip a recipe's deploy is never offered while it loads or when it can't be loaded.
  const action = track && task && (!inDeploy || deployInfo.data) ? primaryAction(track, task, deployInfo.data) : null;
  const busy = useIsMutating({ mutationKey: stepChangeKey(taskId) }) > 0;
  const runningHere = !!task && !!detail.data?.agents.some((a) => a.stepId === task.stepId && (a.state === "working" || a.state === "permission"));
  return (
    <Dialog label={task?.title ?? "Move task"} onClose={onClose}>
      {/* Above the press-anywhere closer, which covers the rest of the window (Paseo's sidebar on desktop). */}
      <View
        testID="move-sheet-frame"
        style={[{ position: "absolute", zIndex: 1, justifyContent: "flex-end" }, frame ? { left: frame.x, top: frame.y, width: frame.width, height: frame.height } : FILL]}
      >
        {/* Before its backdrop, so focus moves into the sheet, not onto the backdrop; above it by zIndex. */}
        <View
          style={{
            zIndex: 1,
            maxHeight: "80%",
            backgroundColor: colors.surface1,
            borderTopLeftRadius: 16,
            borderTopRightRadius: 16,
            borderTopWidth: 1,
            borderColor: colors.border,
          }}
        >
          <ScrollView contentContainerStyle={{ padding: SPACE.lg, paddingBottom: SPACE.xxxl, gap: SPACE.lg }}>
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: SPACE.sm }}>
              <View style={{ flex: 1, gap: SPACE.xs }}>
                <Text style={{ color: colors.foreground, fontSize: TYPE.title, fontWeight: WEIGHT.semibold }} numberOfLines={2}>
                  {task?.title ?? "Loading…"}
                </Text>
                {task ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>
                    {task.key} · {track?.name ?? task.trackId} › {(track && findStep(track, task.stepId)?.name) ?? task.stepId}
                  </Text>
                ) : null}
              </View>
              <Button theme={theme} label="Close" onPress={onClose} />
            </View>
            <ErrorText theme={theme} error={detail.error} />
            {task && action && action.kind !== "advance" ? <StepAction task={task} action={action} theme={theme} busy={busy} onDone={onClose} /> : null}
            {task ? (
              <Section theme={theme} title="Move to">
                <MoveTo
                  task={task}
                  theme={theme}
                  runningHere={runningHere}
                  onChanged={refresh}
                  advance={action?.kind === "advance" ? { stepId: action.stepId, label: action.label } : undefined}
                  onMoved={onClose}
                  busy={busy}
                />
              </Section>
            ) : null}
            {task ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
                {navigation && task.currentAgentId && task.workspaceId ? (
                  <Button
                    theme={theme}
                    kind="secondary"
                    label="Open session"
                    onPress={() => {
                      onClose();
                      openTaskSession(navigation, { workspaceId: task.workspaceId!, agentId: task.currentAgentId! }, { compact });
                    }}
                  />
                ) : null}
                <ArchiveTask
                  task={task}
                  theme={theme}
                  onArchived={() => {
                    refresh();
                    onClose();
                  }}
                />
              </View>
            ) : null}
          </ScrollView>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Close" focusable={false} onPress={onClose} style={[FILL, { backgroundColor: "rgba(0, 0, 0, 0.45)" }]} />
      </View>
      {frame ? <Pressable accessible={false} focusable={false} onPress={onClose} style={FILL} /> : null}
    </Dialog>
  );
}

const FILL = { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 } as const;

/** Approve, or "Done with <step>": the same RPCs as the task detail, which also advance the task. */
function StepAction({
  task,
  action,
  theme,
  busy,
  onDone,
}: {
  task: TaskView;
  action: Extract<PrimaryAction, { kind: "approve" | "complete-step" }>;
  theme: PluginTheme;
  /** A move from the sheet's steps, or this action itself, is in flight. */
  busy: boolean;
  onDone: () => void;
}) {
  const complete = useRpc(taskCompleteStepRpc);
  const refresh = useRefreshAll();
  const leave = useLeaveCleanedUpWorkspace(task);
  const acknowledge = useAcknowledge();
  const after = (result: { task: TaskView }) => {
    refresh();
    leave.after(result);
    onDone();
  };
  const approving = useApprove(task, after);
  const completing = useMutation({
    mutationKey: stepChangeKey(task.id),
    ...ownMove(task.id),
    mutationFn: () => complete({ id: task.id }),
    onSuccess: (result) => {
      acknowledge(action.label);
      after(result);
    },
  });
  const mutation = action.kind === "approve" ? approving : completing;
  return (
    <View style={{ gap: SPACE.sm }}>
      <View>
        <Button
          theme={theme}
          kind="primary"
          fullWidth
          label={mutation.isPending ? (action.kind === "approve" ? "Approving…" : "Moving…") : action.label}
          disabled={busy}
          onPress={() => {
            if (busy) return;
            mutation.mutate();
            leave.early(action.cleansUp);
          }}
        />
      </View>
      <ErrorText theme={theme} error={mutation.error} />
    </View>
  );
}
