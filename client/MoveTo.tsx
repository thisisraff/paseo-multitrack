import type { PluginTheme } from "@getpaseo/plugin";
import { runsInProject } from "../shared/hook-rows.ts";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { taskMoveRpc, type TaskView } from "../shared/rpc.ts";
import { boardSteps } from "../shared/board-steps.ts";
import { DONE, stepLabel, findStep, isMergeStep } from "../shared/tracks.ts";
import { doneArchives } from "../shared/done-actions.ts";
import { movedMessage, ownMove, useAcknowledge } from "./acknowledge.ts";
import { stepChangeKey, useLeaveCleanedUpWorkspace } from "./hooks.ts";
import { useTracks } from "./tracks.ts";
import { gateLabel } from "./TrackBoard.tsx";
import { Button, StepPicker, ErrorText, SPACE, Toggle, TYPE } from "./ui.tsx";

/**
 * Move the task to any of its track's steps (decision 14), or to another track's (decision 45),
 * with the move's options. Shared by the task detail and the board's Move sheet on compact layouts.
 */
type MoveOptions = { stopRunning: boolean; runAutomation: boolean; doneActions: boolean };
const DEFAULT_OPTIONS: MoveOptions = { stopRunning: true, runAutomation: true, doneActions: true };

export function MoveTo({
  task,
  theme,
  runningHere,
  onChanged,
  advance,
  onMoved,
  busy = false,
  primary = false,
}: {
  task: TaskView;
  theme: PluginTheme;
  /** An agent is running in the task's step, so offer to stop it. */
  runningHere: boolean;
  onChanged: () => void;
  /** "Advance to <step>": the same move as picking that step, offered as the main action, in one tap. */
  advance?: { stepId: string; label: string };
  /** After a move succeeded, e.g. to close the sheet it's in. */
  onMoved?: () => void;
  /** Another control is already changing the task's step, so this one must wait for it. */
  busy?: boolean;
  /** The panel's Move to step sub-view, where Move is the one filled button. */
  primary?: boolean;
}) {
  const move = useRpc(taskMoveRpc);
  const [stopRunning, setStopRunning] = useState(true);
  const [runAutomation, setRunAutomation] = useState(true);
  const [doneActions, setDoneActions] = useState(true);
  const tracks = useTracks();
  // The track whose steps are offered. Picking another one is the first half of a move between tracks.
  const [trackId, setTrackId] = useState(task.trackId);
  // A move is pick, then confirm: the picked step shows its options and "Move to <step>".
  const [picked, setPicked] = useState<string | null>(null);
  // A move made elsewhere (a drag on the board) brings the picker back to the task's track.
  useEffect(() => {
    setTrackId(task.trackId);
    setPicked(null);
  }, [task.trackId, task.stepId]);
  const track = tracks.find(trackId);
  const otherTrack = trackId !== task.trackId;
  const leave = useLeaveCleanedUpWorkspace(task);
  const acknowledge = useAcknowledge();
  const mutation = useMutation({
    mutationKey: stepChangeKey(task.id),
    ...ownMove(task.id),
    mutationFn: ({ stepId, options }: { stepId: string; options: MoveOptions }) =>
      move({ id: task.id, stepId, ...(otherTrack ? { trackId } : {}), ...options }),
    onSuccess: (result, { stepId, options }) => {
      acknowledge(movedMessage(track, stepId, options));
      onChanged();
      leave.after(result);
      onMoved?.();
    },
  });
  if (!track) return null;
  // Nothing may move the task while it runs something in its project's main checkout (decision 43).
  if (runsInProject(task)) {
    return <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{task.wrapup?.inProject ? task.wrapup.name : stepLabel(tracks.find(task.trackId) ?? track, task.stepId)} running: the task stays in {stepLabel(tracks.find(task.trackId) ?? track, task.stepId)} until its result is known.</Text>;
  }
  const moveTo = (stepId: string, options: MoveOptions) => {
    if ((!otherTrack && stepId === task.stepId) || mutation.isPending || busy) return;
    mutation.mutate({ stepId, options });
    leave.early(stepId === DONE.id && options.doneActions && doneArchives(track));
  };
  // Another track's steps: the task isn't on it, so it brings no Unknown step of its own.
  const steps = boardSteps(track, otherTrack ? [] : [task]).map((c) => ({ id: c.id, name: c.name, gate: gateLabel(c), current: !otherTrack && c.id === task.stepId }));
  const pickedName = steps.find((c) => c.id === picked)?.name;
  const pickedStep = picked ? findStep(track, picked) : undefined;
  return (
    <View style={{ gap: SPACE.md }}>
      {advance && !otherTrack ? (
        <Button
          theme={theme}
          kind="primary"
          fullWidth
          label={mutation.isPending && mutation.variables?.stepId === advance.stepId ? "Moving…" : advance.label}
          hint={advance.label}
          disabled={mutation.isPending || busy}
          // The one-tap move takes the default options, not those changed for a picked step (decision 31).
          onPress={() => moveTo(advance.stepId, DEFAULT_OPTIONS)}
        />
      ) : null}
      <StepPicker
        theme={theme}
        // A merging track's tasks come only from PRs it adopts: the server refuses a move onto one.
        tracks={tracks.list().filter((t) => t.id === task.trackId || !t.merges)}
        trackId={trackId}
        onTrack={(id) => {
          setTrackId(id);
          setPicked(null);
        }}
        steps={steps}
        picked={picked}
        onPick={setPicked}
      />
      {/* The sub-view shows its options up front, its Move waiting for a pick; elsewhere they open with the pick. */}
      {primary || (picked && pickedName) ? (
        <View style={{ gap: SPACE.xs }}>
          {/* A merge step has no agent, and a move by hand never merges: it waits for Run Merge. */}
          {pickedStep && isMergeStep(pickedStep) ? null : <Toggle theme={theme} label="Start the step's work when moving" checked={runAutomation} onChange={setRunAutomation} />}
          {runningHere ? <Toggle theme={theme} label="Stop the running agent when moving" checked={stopRunning} onChange={setStopRunning} /> : null}
          {task.stepId !== DONE.id && (primary || picked === DONE.id) ? (
            <Toggle theme={theme} label="Run Done's actions when moving to Done" checked={doneActions} onChange={setDoneActions} disabled={picked !== DONE.id} />
          ) : null}
          <View style={{ marginTop: SPACE.sm }}>
            <Button
              theme={theme}
              // Secondary beside the step's main action (Advance, Approve, Start session), the one filled button.
              kind={primary ? "primary" : "secondary"}
              fullWidth
              label={pickedName ? `Move to ${pickedName}` : "Pick a step"}
              hint={pickedName ? `Move to ${pickedName}` : "Pick a step"}
              pending={mutation.isPending && mutation.variables?.stepId === picked ? "Moving…" : undefined}
              disabled={!picked || mutation.isPending || busy}
              onPress={() => picked && moveTo(picked, { stopRunning, runAutomation, doneActions })}
            />
          </View>
        </View>
      ) : null}
      <ErrorText theme={theme} error={mutation.error} />
    </View>
  );
}
