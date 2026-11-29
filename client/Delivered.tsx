import { useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { useMutation } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { useState, type ReactNode } from "react";
import { taskCleanupRpc, taskDoneActionsRpc, type CardView, type TaskView } from "../shared/rpc.ts";
import { shortSha, type Snapshot } from "../shared/snapshot.ts";
import { timeAgo } from "../shared/time.ts";
import { DONE } from "../shared/tracks.ts";
import { useLeaveCleanedUpWorkspace, useRefreshAll } from "./hooks.ts";
import { useTracks } from "./tracks.ts";
import { Docked } from "./dock.tsx";
import { ScriptConfirm, useScriptRun } from "./ScriptConfirm.tsx";
import { ActionRow, Button, ConfirmStrip, DiffSize, ErrorText, OPEN_SESSION_ICON, Section, SPACE, StatusMark, type StatusTone, TYPE, WEIGHT } from "./ui.tsx";
import type { HookRow } from "../shared/hook-rows.ts";

type DoneActionOp = "resume" | "retry" | "skip" | "force" | "stop";

const STEP_LABEL: Record<HookRow["state"], string> = { waiting: "waiting", running: "running", done: "done", needs_you: "needs you", held: "held", failed: "failed", skipped: "skipped", stopped: "not run" };
const STEP_TONE: Record<HookRow["state"], StatusTone> = { waiting: "idle", running: "working", done: "done", needs_you: "needs_me", held: "needs_me", failed: "failed", skipped: "idle", stopped: "idle" };

/**
 * The "Delivered" section: where the task's work ended up when it last reached Done, and what became
 * of its workspace. Hidden until there's something to show. Done's buttons are in Your move (WrapUpMove).
 * `bare` drops the heading, for Your move's Delivered state.
 */
export function Delivered({ task, snapshot, theme, bare = false }: { task: TaskView; snapshot: Snapshot | null; theme: PluginTheme; bare?: boolean }) {
  const state = task.wrapup?.state;
  const kept = task.stepId === DONE.id && task.workspaceId !== null && (!state || state === "done");
  if (!snapshot && !kept) return null;
  const lines = (
    <View style={{ gap: SPACE.xs }}>
      {snapshot ? <SnapshotLines snapshot={snapshot} theme={theme} /> : null}
      {kept ? <KeptLine task={task} theme={theme} /> : null}
    </View>
  );
  return bare ? lines : <Section theme={theme} title="Delivered">{lines}</Section>;
}

function SnapshotLines({ snapshot, theme }: { snapshot: Snapshot; theme: PluginTheme }) {
  const { colors } = theme;
  const line = { color: colors.foreground, fontSize: TYPE.row } as const;
  const muted = { color: colors.foregroundMuted, fontSize: TYPE.meta } as const;
  const { branch, head, base, diff, notes } = snapshot;
  // The PR lives in the header's chip only.
  return (
    <>
      {branch || head ? (
        <Text style={line} selectable>
          {[branch, head && shortSha(head)].filter(Boolean).join(" @ ")}
          {base ? <Text style={muted}>{`  off ${base}`}</Text> : null}
        </Text>
      ) : null}
      {diff ? <DiffSize theme={theme} size={diff} style={line} /> : null}
      {notes.map((note) => (
        <Text key={note} style={muted}>
          {note}
        </Text>
      ))}
      <Text style={muted}>Snapshot taken {timeAgo(snapshot.at)}</Text>
    </>
  );
}

/** "Workspace kept": a Done task whose list has finished without taking it away. */
function KeptLine({ task, theme }: { task: TaskView; theme: PluginTheme }) {
  // A main checkout's archive lets go of the task's sessions only.
  const what = useTracks().find(task.trackId)?.workspace === "main" ? "Sessions" : "Workspace";
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{`${what} kept`}</Text>;
}

/**
 * Your move on a task whose step list stopped (decision 57, FEAT-365), or on Done kept its workspace:
 * held: Skip this step and Clean up anyway…; failed: the output tail, Retry and Skip this step; a hook
 * agent waiting on you: Retry (a fresh session) and Skip this step (the session's row opens it); stopped:
 * Run remaining steps. On Done, while the workspace is still there, Clean up anyway… archives it,
 * confirming in place. Another step's hooks never clean up.
 */
export function WrapUpMove({ task, theme, steps = [] }: { task: TaskView; theme: PluginTheme; /** Done's hook rows: the snapshot, then the wrap-up's actions with their states. */ steps?: readonly HookRow[] }) {
  const doneActions = useRpc(taskDoneActionsRpc);
  const cleanUp = useRpc(taskCleanupRpc);
  const refresh = useRefreshAll();
  const leave = useLeaveCleanedUpWorkspace(task);
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const onSuccess = (result: { task: CardView }) => {
    setConfirming(false);
    setStopping(false);
    refresh();
    leave.after(result);
  };
  const act = useMutation({ mutationFn: (op: DoneActionOp) => doneActions({ id: task.id, op }), onSuccess });
  const clean = useMutation({ mutationFn: () => cleanUp({ id: task.id }), onSuccess });
  const runScript = useScriptRun(task, onSuccess);
  const state = task.wrapup?.state;
  const done = task.stepId === DONE.id;
  const busy = act.isPending || clean.isPending;
  const button = (op: DoneActionOp, label: string, pending: string, kind: "primary" | "secondary") => (
    <Button
      key={op}
      theme={theme}
      kind={kind}
      fullWidth
      label={label}
      pending={act.isPending && act.variables === op ? pending : undefined}
      disabled={busy}
      onPress={() => act.mutate(op)}
    />
  );
  // A held archive is forced past its checks; otherwise it's the archive on its own (Clean up now).
  const cleanUpAnyway =
    done && (state === "held" || state === "stopped" || state === "done" || !state) ? (
      <Button key="clean" theme={theme} kind="destructive" label="Clean up anyway…" disabled={busy} onPress={() => setConfirming(true)} />
    ) : null;
  let primary: ReactNode = null;
  let secondaries: ReactNode[] = [];
  const name = task.wrapup?.name ?? "";
  // A track's columns are its steps: Done's list holds actions, another step's its hooks.
  const item = done ? "action" : "hook";
  if (state === "running" && task.wrapup?.inProject && task.wrapup.run?.state === "running") {
    secondaries = [<Button key="stop" theme={theme} kind="destructive" label={`Stop ${name}…`} disabled={busy} onPress={() => setStopping(true)} />];
  } else if (state === "held" && task.wrapup?.confirm) {
    primary = <Button key="run" theme={theme} kind="primary" fullWidth label={`Run ${name}…`} pending={runScript.opening.isPending && !runScript.confirming ? "Checking…" : undefined} disabled={busy} onPress={runScript.open} />;
    secondaries = [button("skip", `Skip this ${item}`, "Skipping…", "secondary")];
  } else if (state === "held") secondaries = [button("skip", `Skip this ${item}`, "Skipping…", "secondary"), cleanUpAnyway];
  else if (state === "failed") {
    primary = button("retry", done ? "Retry wrap-up" : "Retry", "Retrying…", "primary");
    secondaries = [button("skip", `Skip this ${item}`, "Skipping…", "secondary")];
  } else if (state === "needs_you") {
    secondaries = [...(task.wrapup?.kind === "agent" ? [button("retry", "Retry", "Retrying…", "secondary")] : []), button("skip", `Skip this ${item}`, "Skipping…", "secondary")];
  }
  else if (state === "stopped") {
    primary = button("resume", `Run remaining ${item}s`, "Running…", "primary");
    secondaries = [cleanUpAnyway];
  } else secondaries = [cleanUpAnyway];
  const tail = task.wrapup?.run?.outputTail && state !== "done" ? task.wrapup.run.outputTail : null;
  const { colors } = theme;
  return (
    <View style={{ gap: SPACE.md }}>
      {state && state !== "done" && steps.length > 0 ? (
        <View>
          {steps.map((step) => (
            <View key={step.name} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, minHeight: 28 }}>
              <StatusMark theme={theme} tone={STEP_TONE[step.state]} size={12} />
              <Text style={{ flex: 1, color: colors.foreground, fontSize: TYPE.row, fontWeight: step.current ? WEIGHT.medium : WEIGHT.regular }} numberOfLines={1}>
                {step.name}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{STEP_LABEL[step.state]}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {tail ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.small, fontFamily: "monospace" }} numberOfLines={8} selectable>
          {tail}
        </Text>
      ) : null}
      <Docked>
        {runScript.confirming ? (
          <ScriptConfirm run={runScript} projectName={task.projectName} theme={theme} />
        ) : stopping ? (
          <ConfirmStrip
            theme={theme}
            icon="Square"
            question={`Stop ${name}?`}
            consequence="Stopping may leave it half done: its result is unknown."
            verb={`Stop ${name}`}
            tone="destroy"
            busy={act.isPending && "Stopping…"}
            error={act.error}
            onConfirm={() => act.mutate("stop")}
            onCancel={() => setStopping(false)}
          />
        ) : confirming ? (
          <ConfirmStrip
            theme={theme}
            icon="Trash2"
            question={`Clean up ${task.key} anyway?`}
            consequence="Archives the workspace now, whatever it still holds."
            verb="Clean up"
            tone="destroy"
            busy={busy && "Cleaning up…"}
            error={act.error ?? clean.error}
            onConfirm={() => {
              if (state === "held") act.mutate("force");
              else clean.mutate();
              leave.early(true);
            }}
            onCancel={() => setConfirming(false)}
          />
        ) : (
          <View style={{ gap: SPACE.xs }}>
            <ActionRow primary={primary} secondaries={secondaries} />
            <ErrorText theme={theme} error={act.error ?? clean.error ?? runScript.opening.error} />
          </View>
        )}
      </Docked>
    </View>
  );
}

/**
 * The buttons of a Done task's list: held: Open workspace / Clean up anyway / Skip; failed: Retry /
 * Skip; needs you: Open session / Skip. A board row's; the task detail has WrapUpMove.
 */
export function WrapupActions({
  task,
  theme,
  onOpenWorkspace,
  onOpenSession,
}: {
  task: CardView;
  theme: PluginTheme;
  onOpenWorkspace?: () => void;
  onOpenSession?: () => void;
}) {
  const doneActions = useRpc(taskDoneActionsRpc);
  const refresh = useRefreshAll();
  const leave = useLeaveCleanedUpWorkspace(task);
  const onSuccess = (result: { task: CardView }) => {
    refresh();
    leave.after(result);
  };
  const act = useMutation({ mutationFn: (op: DoneActionOp) => doneActions({ id: task.id, op }), onSuccess });
  const busy = act.isPending;
  const label = (op: DoneActionOp, idle: string, pending: string) => (act.isPending && act.variables === op ? pending : idle);
  const button = (op: DoneActionOp, idle: string, pending: string, kind?: "primary" | "destructive") => (
    <Button
      theme={theme}
      kind={kind}
      label={label(op, idle, pending)}
      disabled={busy}
      onPress={() => {
        act.mutate(op);
        // Only a forced archive surely takes the workspace away; anything else is caught by `after`.
        leave.early(op === "force");
      }}
    />
  );
  const state = task.wrapup?.state;
  let buttons: ReactNode = null;
  if (state === "held") {
    buttons = (
      <>
        {onOpenWorkspace ? <Button theme={theme} kind="primary" label="Open workspace" onPress={onOpenWorkspace} /> : null}
        {button("force", "Clean up anyway", "Cleaning up…", "destructive")}
        {button("skip", "Skip", "Skipping…")}
      </>
    );
  } else if (state === "failed") {
    buttons = (
      <>
        {button("retry", "Retry", "Retrying…", "primary")}
        {button("skip", "Skip", "Skipping…")}
      </>
    );
  } else if (state === "needs_you") {
    buttons = (
      <>
        {onOpenSession ? <Button theme={theme} kind="primary" icon={OPEN_SESSION_ICON} label="Open session" hint={`Open the session for ${task.title}`} onPress={onOpenSession} /> : null}
        {button("skip", "Skip", "Skipping…")}
      </>
    );
  }
  if (!buttons) return null;
  return (
    <View style={{ gap: SPACE.xs }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>{buttons}</View>
      <ErrorText theme={theme} error={act.error} />
    </View>
  );
}
