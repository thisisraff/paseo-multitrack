import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { finishingArchives } from "../shared/done-actions.ts";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { changeRoutes } from "../shared/change-routes.ts";
import { doneTarget, humanStep, stepButtons, type StepButton } from "../shared/human-step.ts";
import { taskCompleteStepRpc, type DeployRunView, type TaskView } from "../shared/rpc.ts";
import { stepLabel, findStep } from "../shared/tracks.ts";
import { ownMove, useAcknowledge } from "./acknowledge.ts";
import { DeployConfirm, DeployFacts, StopConfirm, useDeploy } from "./DeployStep.tsx";
import { Docked } from "./dock.tsx";
import { useDeployInfo, useLeaveCleanedUpWorkspace, useMergePr, useRebase } from "./hooks.ts";
import { MergeConfirm } from "./MergeStep.tsx";
import { RequestChangesForm } from "./RequestChangesForm.tsx";
import { useTracks } from "./tracks.ts";
import { ActionRow, Button, ErrorText, SPACE, TYPE } from "./ui.tsx";

type Theme = PluginSurfaceProps["theme"];

/**
 * Your move in a step that's yours to do (Tests & QA, Deploy, Decide): one filled button, at most two
 * beside it. Merge PR while the PR is open (decision 44), Deploy… in a Deploy step (decision 43), else Done
 * with. Merge, Deploy, Redeploy and Stop deploy confirm in place of the buttons; Request changes… opens the
 * Request changes form under them, whose Send then takes the fill.
 */
export function HumanStep({
  task,
  theme,
  onChanged,
  seed = null,
}: {
  task: TaskView;
  theme: Theme;
  onChanged: () => void;
  /** What Request changes starts from when no failed deploy says otherwise: a failing hook's report (FEAT-365). */
  seed?: string | null;
}) {
  const complete = useRpc(taskCompleteStepRpc);
  const [form, setForm] = useState(false);
  const leave = useLeaveCleanedUpWorkspace(task);
  const acknowledge = useAcknowledge();
  const track = useTracks().find(task.trackId);
  const mutation = useMutation({
    ...ownMove(task.id),
    mutationFn: () => complete({ id: task.id }),
    onSuccess: (result) => {
      acknowledge(`Done with ${stepLabel(track, task.stepId)}`);
      onChanged();
      leave.after(result);
    },
  });
  const mergePr = useMergePr(task.id, (result) => leave.after(result));
  const rebase = useRebase(task, track, onChanged);
  const inDeploy = !!track && !!findStep(track, task.stepId)?.deploy;
  const deployInfo = useDeployInfo(task.id, inDeploy);
  const step = track && humanStep(track, task, deployInfo.data);
  const deploy = useDeploy(task, step?.deploy, async () => (await deployInfo.refetch({ throwOnError: true })).data ?? null, onChanged);
  if (!step) return null;
  // Not only while pending: a first answer of nothing means the task has left Deploy and this view hasn't heard, which isn't "no recipe".
  if (step.deploy && !deployInfo.data && !deployInfo.isError) {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
        <ActivityIndicator accessibilityLabel="Loading Deploy" size="small" color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted }}>Loading Deploy…</Text>
      </View>
    );
  }
  const routes = changeRoutes(track, task);
  const asking = rebase?.askFresh;
  const failure = task.deploy?.kind === "deploy" && task.deploy.state === "failed" ? task.deploy : null;
  const busy = mutation.isPending || !!rebase?.busy || mergePr.merging.isPending;
  // Unknown isn't "no recipe": a failed lookup never reads as a manual Deploy.
  const infoFailed = !!step.deploy && !deployInfo.data && deployInfo.isError;
  const status = step.deploy?.status;
  // While the form is open, its Send is the one filled button: the step's own drops to secondary.
  const fill = form ? "secondary" : "primary";

  const layout = stepButtons(step, { infoFailed, changes: routes.length > 0 && !form });
  // The step's filled button takes the fill; the rest are secondary.
  const kind = (button: StepButton) => (layout.primary === button ? fill : "secondary");
  const buttons: Record<StepButton, () => ReactNode> = {
    // GitHub can't merge a conflicting PR, so the rebase stands in for Merge; it asks GitHub again first (useRebase).
    rebase: () => (
      <Button
        key="rebase"
        theme={theme}
        kind={kind("rebase")}
        fullWidth
        label={rebase?.label ?? "Rebase"}
        pending={asking?.isPending ? "Asking…" : undefined}
        disabled={busy || !asking}
        onPress={() => asking?.mutate()}
      />
    ),
    merge: () => (
      <Button
        key="merge"
        theme={theme}
        kind={kind("merge")}
        fullWidth
        label={step.merge!.label}
        pending={mergePr.opening.isPending ? "Checking the PR…" : undefined}
        disabled={busy}
        onPress={() => mergePr.opening.mutate()}
      />
    ),
    reload: () => (
      <Button key="reload" theme={theme} kind={kind("reload")} fullWidth label="Reload deploy info" pending={deployInfo.isFetching ? "Reloading…" : undefined} onPress={() => void deployInfo.refetch()} />
    ),
    stop: () => <Button key="stop" theme={theme} kind="destructive" label="Stop deploy…" onPress={deploy.askStop} />,
    deploy: () => (
      <Button
        key="deploy"
        theme={theme}
        kind={kind("deploy")}
        fullWidth
        label={step.deploy!.action === "retry" ? "Redeploy…" : "Deploy…"}
        pending={deploy.opening.isPending ? "Checking deploy target…" : undefined}
        disabled={!!step.deploy!.disabledReason}
        onPress={() => deploy.opening.mutate()}
      />
    ),
    done: () => (
      <Button
        key="done"
        theme={theme}
        fullWidth
        kind={kind("done")}
        label={step.merge ? "Done without merging" : step.done!.label}
        hint={step.merge ? "Done without merging" : step.done!.label}
        pending={mutation.isPending ? "Moving…" : undefined}
        disabled={busy}
        onPress={() => {
          mutation.mutate();
          leave.early(!!track && finishingArchives(track, task.stepId));
        }}
      />
    ),
    changes: () => <Button key="changes" theme={theme} fullWidth label={failure ? "Request changes with output…" : "Request changes…"} disabled={busy} onPress={() => setForm(true)} />,
  };
  const primary = layout.primary ? buttons[layout.primary]() : null;
  const secondaries = layout.secondaries.map((b) => buttons[b]());

  // Each prompt lasts only as long as what it asks about: the task can move or the run finish while one is open, and this view stays mounted.
  const confirmingDeploy = !!deploy.confirming && (step.deploy?.action === "deploy" || step.deploy?.action === "retry");
  const confirmation = step.merge && mergePr.opening.data ? (
    <MergeConfirm
      pr={mergePr}
      theme={theme}
      next={doneTarget(track, findStep(track, task.stepId)!)?.name}
      rebase={
        rebase
          ? {
              label: rebase.label,
              busy: rebase.mutation.isPending,
              error: rebase.mutation.error,
              start: (c, close) => rebase.mutation.mutate({ prNumber: c.prNumber, base: c.baseBranch }, { onSuccess: close }),
            }
          : undefined
      }
    />
  ) : confirmingDeploy ? (
    <DeployConfirm deploy={deploy} retry={step.deploy?.action === "retry"} theme={theme} />
  ) : deploy.stopping && status === "running" ? (
    <StopConfirm deploy={deploy} theme={theme} />
  ) : null;

  return (
    <View style={{ gap: SPACE.md }}>
      {infoFailed ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>Couldn't load Deploy for {task.projectName}.</Text> : null}
      {/* The confirmation states what Deploy runs, so the facts step aside while it's open. */}
      {step.deploy && !infoFailed && !confirmingDeploy ? <DeployFacts task={task} step={step.deploy} info={deployInfo.data ?? null} projectName={deployInfo.data?.projectName ?? task.projectName} theme={theme} /> : null}
      {asking?.data?.clean && task.pr ? <CleanNow theme={theme} prNumber={task.pr.number} onGone={asking.reset} /> : null}
      <ErrorText theme={theme} error={deployInfo.error ?? deploy.opening.error ?? mergePr.opening.error ?? mutation.error ?? asking?.error} />
      <Docked>{confirmation ?? <ActionRow primary={primary} secondaries={secondaries} stack={!!step.deploy} />}</Docked>
      {form ? (
        <RequestChangesForm
          task={task}
          theme={theme}
          routes={routes}
          seed={failure ? failedDeployFeedback(failure) : (seed ?? "")}
          onCancel={() => setForm(false)}
          onSent={() => {
            setForm(false);
            onChanged();
          }}
        />
      ) : null}
    </View>
  );
}

/** The rebase found nothing to rebase: Merge is back, and this says why, for a few seconds. */
function CleanNow({ theme, prNumber, onGone }: { theme: Theme; prNumber: number; onGone: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onGone, CLEAN_NOW_MS);
    return () => clearTimeout(timer);
  }, [onGone]);
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{`PR #${prNumber} merges cleanly now`}</Text>;
}

const CLEAN_NOW_MS = 4000;

/** Request changes after a failed deploy starts from what the deploy printed. */
function failedDeployFeedback(run: DeployRunView): string {
  const exit = run.exitCode === null ? "it couldn't start" : `exit ${run.exitCode}`;
  const output = run.outputTail ?? run.reason ?? "";
  return `The deploy failed (${exit}):\n\n\`\`\`\n${output}\n\`\`\`\n`;
}
