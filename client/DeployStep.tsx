import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Text, View } from "react-native";
import type { HumanStep } from "../shared/human-step.ts";
import { PROJECT_FILE } from "../shared/project-file.ts";
import { deployStartRpc, deployStopRpc, type DeployConfirmation, type TaskView } from "../shared/rpc.ts";
import { timeAgo } from "../shared/time.ts";
import { openTrackerSettings } from "./host.ts";
import { MONO } from "./markdown/Markdown.tsx";
import { Button, ConfirmStrip, LinkButton, SPACE, TYPE } from "./ui.tsx";

type Theme = PluginSurfaceProps["theme"];

const CODE = { fontFamily: MONO, fontSize: TYPE.meta } as const;

/**
 * The Deploy step's own part (decision 43): Deploy… and Redeploy… open a confirmation with the exact
 * command and the values it gets, asked of the server again so it shows what would run now; Stop
 * deploy… confirms too. The human step lays out the buttons; this holds what they do.
 */
export function useDeploy(task: TaskView, step: HumanStep["deploy"] | undefined, confirm: () => Promise<DeployConfirmation | null>, onChanged: () => void) {
  const start = useRpc(deployStartRpc);
  const stop = useRpc(deployStopRpc);
  const [stopping, setStopping] = useState(false);
  // The confirmation is the mutation's own data, so resetting it also drops an answer still on its way.
  const opening = useMutation({ mutationFn: confirm });
  const starting = useMutation({
    mutationFn: (c: DeployConfirmation) => start({ id: task.id, command: c.command ?? "", timeoutMinutes: c.timeoutMinutes ?? 0, env: c.env }),
    onSuccess: () => {
      opening.reset();
      onChanged();
    },
  });
  const stopMutation = useMutation({
    mutationFn: () => stop({ id: task.id }),
    onSuccess: () => {
      setStopping(false);
      onChanged();
    },
  });
  // A prompt ends with what it asks about: the task can move or the run finish while it's open, and left set it would return, stale error included, the next time the step offers that action.
  const canDeploy = step?.action === "deploy" || step?.action === "retry";
  const running = step?.status === "running";
  useEffect(() => {
    if (canDeploy) return;
    opening.reset();
    starting.reset();
  }, [canDeploy]);
  useEffect(() => {
    if (running) return;
    setStopping(false);
    stopMutation.reset();
  }, [running]);
  return {
    opening,
    starting,
    stopMutation,
    confirming: opening.data ?? null,
    stopping,
    askStop: () => setStopping(true),
    cancel: () => {
      opening.reset();
      setStopping(false);
      starting.reset();
      stopMutation.reset();
    },
  };
}

/** What the step says about the deploy above its buttons: what Deploy runs, how long it's run, why it can't start, the failure's output, or that there's no recipe. */
export function DeployFacts({ task, step, info, projectName, theme }: { task: TaskView; step: NonNullable<HumanStep["deploy"]>; info: DeployConfirmation | null; projectName: string; theme: Theme }) {
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.meta };
  if (step.status === "running") return <Text style={muted}>{task.deploy ? `Started ${timeAgo(task.deploy.startedAt)}` : "Started"}</Text>;
  if (step.status === "manual") {
    return (
      <View style={{ gap: SPACE.xs, alignItems: "flex-start" }}>
        {info?.recipe === "agent" ? (
          <Text style={muted}>{projectName}'s deploy recipe is a prompt: its agent says what deploying takes, and you ship it yourself.</Text>
        ) : info?.recipe === "manual" ? (
          <>
            <Text style={muted}>{projectName}'s {PROJECT_FILE} doesn't read, so Deploy has no command to run.</Text>
            <LinkButton theme={theme} muted label="Fix the project file" hint="Open Multitrack's settings, which has a sample project file" onPress={openTrackerSettings} />
          </>
        ) : (
          <>
            <Text style={muted}>{projectName} has no deploy recipe in {PROJECT_FILE}.</Text>
            <LinkButton theme={theme} muted label="Add a deploy recipe" hint="Open Multitrack's settings, which has a sample project file" onPress={openTrackerSettings} />
          </>
        )}
      </View>
    );
  }
  if (task.deploy?.kind === "deploy" && (step.status === "failed" || step.status === "unknown") && (task.deploy.outputTail || task.deploy.reason)) {
    return <OutputBox theme={theme} text={task.deploy.outputTail ?? task.deploy.reason ?? ""} />;
  }
  const branch = info?.env.find((e) => e.name === "MULTITRACK_BRANCH")?.value;
  const base = info?.env.find((e) => e.name === "MULTITRACK_BASE")?.value;
  return (
    <View style={{ gap: SPACE.xs }}>
      {step.status === "ready" && info?.command ? (
        <>
          <Fact theme={theme} label="Runs" value={info.command} mono />
          {branch ? <Fact theme={theme} label="From" value={base ? `${branch} → ${base}` : branch} mono /> : null}
          {info.timeoutMinutes !== null ? <Fact theme={theme} label="Stops after" value={`${info.timeoutMinutes} min`} /> : null}
        </>
      ) : null}
      {step.disabledReason ? <Text style={muted}>{step.disabledReason}</Text> : null}
    </View>
  );
}

/** One key-value line of the deploy's facts: a muted label column, then the value. */
function Fact({ theme, label, value, mono = false }: { theme: Theme; label: string; value: string; mono?: boolean }) {
  return (
    <View style={{ flexDirection: "row", gap: SPACE.md }}>
      <Text style={{ width: 88, color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{label}</Text>
      <Text selectable numberOfLines={1} style={[mono ? CODE : { fontSize: TYPE.meta }, { flex: 1, color: theme.colors.foreground }]}>
        {value}
      </Text>
    </View>
  );
}

/** A failed run's output in a mono box, its last lines first shown; Full output unfolds the rest. Failures are never folded away. */
function OutputBox({ theme, text }: { theme: Theme; text: string }) {
  const [full, setFull] = useState(false);
  return (
    <View style={{ gap: SPACE.xs, alignItems: "flex-start" }}>
      <View style={{ alignSelf: "stretch", backgroundColor: theme.colors.surface0, borderRadius: 6, padding: SPACE.md }}>
        <Text selectable numberOfLines={full ? undefined : 8} style={[CODE, { color: theme.colors.foreground }]}>
          {text}
        </Text>
      </View>
      <Button theme={theme} kind="quiet" label={full ? "Less output" : "Full output"} icon={full ? "ChevronUp" : "ChevronRight"} onPress={() => setFull(!full)} />
    </View>
  );
}

/** Deploy's confirmation, in place of the step's buttons: what it runs and where, its values one tap away. */
export function DeployConfirm({ deploy, retry, theme }: { deploy: ReturnType<typeof useDeploy>; retry: boolean; theme: Theme }) {
  const c = deploy.confirming!;
  const [values, setValues] = useState(false);
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.meta };
  if (c.recipe !== "command" || c.command === null) {
    return (
      <ConfirmStrip theme={theme} icon="TriangleAlert" question={`${c.projectName} has no deploy command any more`} consequence="Ship it yourself, then finish Deploy." verb="Deploy" tone="forward" disabled onConfirm={() => {}} onCancel={deploy.cancel} />
    );
  }
  return (
    <ConfirmStrip
      theme={theme}
      icon="Rocket"
      question={`${retry ? "Redeploy" : "Deploy"} ${c.projectName}?`}
      consequence={`Runs the command in ${c.cwd}${c.timeoutMinutes !== null ? `, stopped after ${c.timeoutMinutes} min` : ""}.`}
      verb={retry ? "Redeploy" : "Deploy"}
      tone="forward"
      busy={deploy.starting.isPending && "Starting…"}
      disabled={!!c.waitingFor}
      error={deploy.starting.error}
      onConfirm={() => deploy.starting.mutate(c)}
      onCancel={deploy.cancel}
    >
      <Text selectable style={[CODE, { color: theme.colors.foreground }]}>
        {c.command}
      </Text>
      {c.warnings.map((w) => (
        <View key={w} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
          <Icon name="TriangleAlert" size={12} color={theme.colors.statusWarning} />
          <Text style={{ color: theme.colors.statusWarning, fontSize: TYPE.meta }}>{w}</Text>
        </View>
      ))}
      {c.waitingFor ? <Text style={muted}>Waiting: {c.waitingFor.title} is deploying</Text> : null}
      <View style={{ alignItems: "flex-start" }}>
        <Button theme={theme} kind="quiet" label={values ? "Hide its values" : "Show its values"} icon={values ? "ChevronUp" : "ChevronRight"} onPress={() => setValues(!values)} />
      </View>
      {values ? (
        <View style={{ gap: SPACE.xs }}>
          {c.env.map((e) => (
            <Text key={e.name} selectable style={[CODE, { color: theme.colors.foreground }]}>
              {e.name}={e.value}
            </Text>
          ))}
        </View>
      ) : null}
    </ConfirmStrip>
  );
}

/** Stop deploy's confirmation. */
export function StopConfirm({ deploy, theme }: { deploy: ReturnType<typeof useDeploy>; theme: Theme }) {
  return (
    <ConfirmStrip
      theme={theme}
      icon="Square"
      question="Stop the deploy?"
      consequence="Stopping may leave the deploy half done."
      verb="Stop deploy"
      tone="destroy"
      busy={deploy.stopMutation.isPending && "Stopping…"}
      error={deploy.stopMutation.error}
      onConfirm={() => deploy.stopMutation.mutate()}
      onCancel={deploy.cancel}
    />
  );
}
