import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { changeRoutes } from "../shared/change-routes.ts";
import { finishingArchives } from "../shared/done-actions.ts";
import { taskUnarchiveRpc, type TaskAgentView, type TaskEventView, type TaskView } from "../shared/rpc.ts";
import type { Snapshot } from "../shared/snapshot.ts";
import { timeAgo } from "../shared/time.ts";
import { DONE, stepLabel, findStep, isHumanStep } from "../shared/tracks.ts";
import { reasonLabel } from "../shared/reason-label.ts";
import { statusSession, yourMove, type YourMove as Move } from "../shared/your-move.ts";
import { useAcknowledge } from "./acknowledge.ts";
import { Delivered, WrapUpMove } from "./Delivered.tsx";
import { Docked } from "./dock.tsx";
import type { DocTab } from "./host.ts";
import { useApprove, useDeployInfo, useLeaveCleanedUpWorkspace, useRefreshAll } from "./hooks.ts";
import { HumanStep } from "./HumanStep.tsx";
import { RunMerge } from "./MergeStep.tsx";
import { Markdown, type DocFiles } from "./markdown/Markdown.tsx";
import { hookFailurePrefill, type HookRow } from "../shared/hook-rows.ts";
import { QuestionList, ReplyForm } from "./Questions.tsx";
import { PermissionMove, RequestButtons } from "./RequestAnswer.tsx";
import { RequestChangesForm } from "./RequestChangesForm.tsx";
import { ScriptStep } from "./ScriptStep.tsx";
import { sessionLabels, sessionState } from "./SessionSwitcher.tsx";
import { useBacklogAction } from "./StartSession.tsx";
import { ballTone } from "./style.ts";
import { useTracks } from "./tracks.ts";
import { ActionRow, Button, DecisionBlock, ErrorText, QuietLink, SPACE, StatusLine } from "./ui.tsx";

/** What both hosts need to work out Your move: `yourMove()` over the task, its sessions and its latest event. */
export function useYourMove(task: TaskView, agents: readonly TaskAgentView[], events: readonly TaskEventView[], offerStart: boolean): Move {
  const track = useTracks().find(task.trackId);
  const labels = sessionLabels(agents, track);
  // Same query as HumanStep's, so the headline and the Deploy button agree on whether a recipe exists.
  const deployInfo = useDeployInfo(task.id, !!track && !!findStep(track, task.stepId)?.deploy);
  return yourMove({
    track,
    task,
    deployInfo: deployInfo.data,
    agents: agents.map((a) => ({ agentId: a.agentId, stepId: a.stepId, state: a.state, label: labels.get(a.agentId) ?? "session" })),
    latestEvent: events[0]?.summary ?? null,
    offerStart,
  });
}

/**
 * Your move (decision 62): the page's one container, with the status line, the headline and the state's
 * decision. `offerStart` can make starting the step's agent the move.
 */
export function YourMove({
  task,
  agents,
  events,
  snapshot,
  theme,
  files,
  offerStart,
  focus,
  hooks = [],
  here,
  onOpen,
  onExpand,
  onChanged,
}: {
  task: TaskView;
  agents: readonly TaskAgentView[];
  events: readonly TaskEventView[];
  snapshot: Snapshot | null;
  theme: PluginTheme;
  files?: DocFiles;
  offerStart: boolean;
  focus?: "reply";
  /** The current step's hooks: in Done, the wrap-up's steps. */
  hooks?: readonly HookRow[];
  /** The session this panel sits beside: named on the status line, it's tagged This session. */
  here?: string;
  /** The status line's Open: the session behind the status, else the task's current one. Undefined when there's nothing to open. */
  onOpen?: (agentId: string) => void;
  /** See more: the full report (a plan). */
  /** Opens the task's full page at a tab: the whole plan, or a script run's whole output. */
  onExpand?: (tab: DocTab) => void;
  onChanged: () => void;
}) {
  const move = useYourMove(task, agents, events, offerStart);
  const step = findStep(useTracks().find(task.trackId) ?? { steps: [] }, task.stepId);
  const humanStepNow = !!step && isHumanStep(step);
  const failedWrapup = task.wrapup?.state === "failed";
  const track = useTracks().find(task.trackId);
  // An archived task and a failed wrap-up are the task's own states, whatever a session last said.
  const session = task.archivedAt || failedWrapup ? undefined : agents.find((a) => a.agentId === statusSession(move, { task, agents }));
  // Open goes where the old Open session went when the status is the task's own: its current session. None (Done after its sessions ended): no Open.
  const target = session ?? agents.find((a) => a.agentId === task.currentAgentId);
  const status = (
    <StatusLine
      theme={theme}
      tone={failedWrapup ? "failed" : task.archivedAt ? "idle" : ballTone(task.ball.state)}
      reason={task.archivedAt ? "Archived" : session ? capitalize(reasonLabel(task, track) ?? sessionState(session)) : task.ball.reason}
      since={timeAgo(task.archivedAt ?? task.ball.since)}
      title={target?.title}
      place={target ? `${sessionLabels(agents, track).get(target.agentId) ?? "ad-hoc"} session` : null}
      here={!!target && target.agentId === here}
      onOpen={onOpen && target && (() => onOpen(target.agentId))}
    />
  );
  return (
    <DecisionBlock theme={theme} status={status} headline={move.headline}>
      <MoveBody
        move={move}
        task={task}
        snapshot={snapshot}
        theme={theme}
        files={files}
        focus={focus}
        hooks={hooks}
        humanStepNow={humanStepNow}
        hookReport={agents.find((a) => a.agentId === task.wrapup?.agentId)?.report?.message ?? null}
        onExpand={onExpand}
        onChanged={onChanged}
      />
    </DecisionBlock>
  );
}

function MoveBody({
  move,
  task,
  snapshot,
  theme,
  files,
  focus,
  hooks,
  humanStepNow,
  hookReport,
  onExpand,
  onChanged,
}: {
  move: Move;
  task: TaskView;
  snapshot: Snapshot | null;
  theme: PluginTheme;
  files?: DocFiles;
  focus?: "reply";
  hooks: readonly HookRow[];
  /** The task's step is a step you finish yourself, so a failed hook leaves its Request changes. */
  humanStepNow: boolean;
  /** The current hook agent's report, for Request changes to start from. */
  hookReport: string | null;
  onExpand?: (tab: DocTab) => void;
  onChanged: () => void;
}): ReactNode {
  switch (move.kind) {
    case "archived":
      return <Unarchive task={task} theme={theme} onChanged={onChanged} />;
    case "questions":
      return <ReplyForm task={task} theme={theme} files={files} onChanged={onChanged} autoFocus={focus === "reply"} />;
    case "permission":
      return <PermissionMove task={task} theme={theme} />;
    case "plan":
      return <PlanMove task={task} theme={theme} files={files} onExpand={onExpand && (() => onExpand("report"))} onChanged={onChanged} />;
    case "wait-elsewhere":
      // Questions the tracker can't answer are still worth reading here; the session takes the reply.
      return task.ball.questions.length > 0 ? <QuestionList questions={task.ball.questions} theme={theme} files={files} /> : null;
    case "approval":
      return <Approval task={task} theme={theme} onChanged={onChanged} />;
    case "step":
      return <HumanStep task={task} theme={theme} onChanged={onChanged} />;
    case "merge":
      return <RunMerge task={task} theme={theme} />;
    case "script":
      return <ScriptStep task={task} theme={theme} onChanged={onChanged} onShowMore={onExpand && (() => onExpand("output"))} />;
    case "wrapup":
      return (
        <>
          {task.stepId === DONE.id ? <Delivered task={task} snapshot={snapshot} theme={theme} bare /> : null}
          {/* A human step's failed hook still leaves Request changes, starting from what the hook found. */}
          {humanStepNow ? <HumanStep task={task} theme={theme} onChanged={onChanged} seed={hookFailurePrefill(task.wrapup, hookReport)} /> : null}
          {/* Last, so on a phone its buttons (Run, Retry, Skip, Stop) take the dock: the newest to mount wins it. */}
          <WrapUpMove task={task} theme={theme} steps={hooks} />
        </>
      );
    // One component in one position on purpose: a failed Start turns the first case into the second on the
    // refresh, and a remount would take the error with it.
    case "backlog":
    case "start-agent":
      return <StartAgent task={task} theme={theme} />;
    case "delivered":
      return <Delivered task={task} snapshot={snapshot} theme={theme} bare />;
    default:
      return null;
  }
}

/** A plan approval: Approve plan, or Keep planning…, which opens the Request changes form with the note. */
function PlanMove({ task, theme, files, onExpand, onChanged }: { task: TaskView; theme: PluginTheme; files?: DocFiles; onExpand?: () => void; onChanged: () => void }) {
  const [form, setForm] = useState(false);
  return (
    <View style={{ gap: SPACE.md }}>
      {task.ball.message ? (
        // The plan is what's being decided, so it reads here, folded, and the page leaves out its Latest report.
        <View style={{ gap: SPACE.xs, alignItems: "flex-start" }}>
          <View style={{ alignSelf: "stretch" }}>
            <Markdown source={task.ball.message} theme={theme} files={files} collapsedLines={6} inlineToggle={!onExpand} />
          </View>
          {onExpand ? <QuietLink theme={theme} label="See more" hint="Read the whole plan" onPress={onExpand} /> : null}
        </View>
      ) : null}
      {form ? null : <RequestButtons task={task} theme={theme} decision={{ allowOnly: true, extra: <Button theme={theme} fullWidth label="Keep planning…" onPress={() => setForm(true)} /> }} />}
      {form ? <RequestChangesForm task={task} theme={theme} routes={[{ kind: "keep-planning" }]} onCancel={() => setForm(false)} onSent={() => (setForm(false), onChanged())} /> : null}
    </View>
  );
}

/** An approval gate: Approve, or Request changes…, whose form also offers Reject. */
function Approval({ task, theme, onChanged }: { task: TaskView; theme: PluginTheme; onChanged: () => void }) {
  const track = useTracks().find(task.trackId);
  const leave = useLeaveCleanedUpWorkspace(task);
  const [form, setForm] = useState(false);
  const approving = useApprove(task, (result) => {
    onChanged();
    leave.after(result);
  });
  const approveButton = (
    <Button
      theme={theme}
      kind={form ? "secondary" : "primary"}
      fullWidth
      label="Approve"
      hint={`Approve ${stepLabel(track, task.stepId)}`}
      pending={approving.isPending ? "Approving…" : undefined}
      onPress={() => {
        approving.mutate();
        leave.early(!!track && finishingArchives(track, task.stepId));
      }}
    />
  );
  return (
    <View style={{ gap: SPACE.md }}>
      <Docked>
        <View style={{ gap: SPACE.xs }}>
          <ActionRow primary={approveButton} secondaries={form ? [] : [<Button key="changes" theme={theme} fullWidth label="Request changes…" onPress={() => setForm(true)} />]} />
          <ErrorText theme={theme} error={approving.error} />
        </View>
      </Docked>
      {form ? <RequestChangesForm task={task} theme={theme} routes={changeRoutes(track, task)} onCancel={() => setForm(false)} onSent={() => (setForm(false), onChanged())} /> : null}
    </View>
  );
}

/** An archived task's one action. */
function Unarchive({ task, theme, onChanged }: { task: TaskView; theme: PluginTheme; onChanged: () => void }) {
  const unarchive = useRpc(taskUnarchiveRpc);
  const acknowledge = useAcknowledge();
  const mutation = useMutation({
    mutationFn: () => unarchive({ id: task.id }),
    onSuccess: () => {
      acknowledge(`Unarchived ${task.key}`);
      onChanged();
    },
  });
  return (
    <Docked>
      <View style={{ gap: SPACE.xs }}>
        <Button theme={theme} kind="primary" fullWidth label="Unarchive" pending={mutation.isPending ? "Unarchiving…" : undefined} onPress={() => mutation.mutate()} />
        <ErrorText theme={theme} error={mutation.error} />
      </View>
    </Docked>
  );
}

/** Move a Backlog task on, or start the step's agent with the step's own settings on an agent step with nothing running. */
function StartAgent({ task, theme }: { task: TaskView; theme: PluginTheme }) {
  const { action, pending, error, run } = useBacklogAction(task);
  const name = stepLabel(useTracks().find(task.trackId), task.stepId);
  return (
    <Docked>
      <View style={{ gap: SPACE.xs }}>
        <Button theme={theme} kind="primary" fullWidth label={action?.label ?? `Start ${name} agent`} pending={pending} onPress={() => run()} />
        <ErrorText theme={theme} error={error} />
      </View>
    </Docked>
  );
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
