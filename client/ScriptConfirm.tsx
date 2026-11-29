import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { errorMessage } from "../shared/errors.ts";
import { hookPrepareRpc, taskDoneActionsRpc, type CardView, type HookConfirmation, type TaskView } from "../shared/rpc.ts";
import { Button, ConfirmStrip, SPACE, TYPE } from "./ui.tsx";

const MONO = { fontFamily: "ui-monospace, Menlo, monospace", fontSize: TYPE.meta } as const;
const CHANGED = "Changed since you confirmed";
const WAITING_POLL_MS = 6000;

/**
 * A `confirm: true` script's Run (decision 43): the confirmation is asked of the server, so it shows
 * what would run now, and Run sends exactly what it showed. A Run refused because something changed
 * asks again, with why.
 */
export function useScriptRun(task: Pick<TaskView, "id">, onSuccess: (result: { task: CardView }) => void) {
  const prepare = useRpc(hookPrepareRpc);
  const doneActions = useRpc(taskDoneActionsRpc);
  const opening = useMutation({ mutationFn: () => prepare({ id: task.id }) });
  // A pending or failed refresh clears the mutation's data, so the shown confirmation lives here and only an answer replaces it.
  // Per-call callbacks don't fire after a reset, so cancelling also drops an answer still on its way.
  const [confirming, setConfirming] = useState<HookConfirmation | null>(null);
  const ask = () => opening.mutate(undefined, { onSuccess: setConfirming });
  const running = useMutation({
    mutationFn: ({ command, cwd, timeoutMinutes, env }: HookConfirmation) => doneActions({ id: task.id, op: "run", confirmed: { command, cwd, timeoutMinutes, env } }),
    onSuccess: (result) => {
      opening.reset();
      setConfirming(null);
      onSuccess(result);
    },
    onError: (err) => {
      if (errorMessage(err).includes(CHANGED)) ask();
    },
  });
  const waiting = !!confirming?.waitingFor;
  // Run stays off while another task holds the project, and nothing else refreshes a mutation's answer, so ask again until it's free.
  useEffect(() => {
    if (!waiting || opening.isPending) return;
    const timer = setTimeout(ask, WAITING_POLL_MS);
    return () => clearTimeout(timer);
  }, [waiting, opening.isPending, confirming]);
  return {
    opening,
    running,
    confirming,
    open: () => {
      running.reset();
      ask();
    },
    cancel: () => {
      opening.reset();
      setConfirming(null);
      running.reset();
    },
  };
}

/** The script's confirmation, in place of the buttons: its command and where it runs, its values one tap away. */
export function ScriptConfirm({ run, projectName, theme }: { run: ReturnType<typeof useScriptRun>; projectName: string; theme: PluginTheme }) {
  const c = run.confirming!;
  const [values, setValues] = useState(false);
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.meta };
  return (
    <ConfirmStrip
      theme={theme}
      icon="Play"
      question={`Run ${c.name}?`}
      consequence={`Runs in ${c.cwd}, stopped after ${c.timeoutMinutes} min.`}
      verb={`Run ${c.name}`}
      tone="forward"
      busy={run.running.isPending && "Starting…"}
      disabled={!!c.waitingFor || run.opening.isPending}
      error={run.running.error}
      onConfirm={() => run.running.mutate(c)}
      onCancel={run.cancel}
    >
      <Text selectable style={[MONO, { color: theme.colors.foreground }]}>
        {c.command}
      </Text>
      {c.warnings.map((w) => (
        <View key={w} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
          <Icon name="TriangleAlert" size={12} color={theme.colors.statusWarning} />
          <Text style={{ color: theme.colors.statusWarning, fontSize: TYPE.meta }}>{w}</Text>
        </View>
      ))}
      {c.waitingFor ? <Text style={muted}>{`Waiting: ${c.waitingFor.key} ${c.waitingFor.title} is running in ${projectName}`}</Text> : null}
      <View style={{ alignItems: "flex-start" }}>
        <Button theme={theme} kind="quiet" label={values ? "Hide its values" : "Show its values"} icon={values ? "ChevronUp" : "ChevronRight"} onPress={() => setValues(!values)} />
      </View>
      {values ? (
        <View style={{ gap: SPACE.xs }}>
          {c.env.map((e) => (
            <Text key={e.name} selectable style={[MONO, { color: theme.colors.foreground }]}>
              {e.name}={e.value}
            </Text>
          ))}
        </View>
      ) : null}
    </ConfirmStrip>
  );
}
