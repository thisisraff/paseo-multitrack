import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { doneArchives, hooksRunning } from "../shared/done-actions.ts";
import { backlogAction, type BacklogAction } from "../shared/primary-action.ts";
import { taskStartSessionRpc, type CardView, type TaskView } from "../shared/rpc.ts";
import { BACKLOG, DONE, stepLabel, findStep, hasOwnWork, isAgentStep, isScriptStep } from "../shared/tracks.ts";
import { ownMove, useAcknowledge } from "./acknowledge.ts";
import { useLeaveCleanedUpWorkspace, useProviders, useRefreshAll, useSessionModels, useSessionModes, useTaskModels } from "./hooks.ts";
import { defaultModeLabel, providerLabel, providerOptions as availableOptions } from "./providers.ts";
import { useDropMove } from "./TrackBoard.tsx";
import { useTracks } from "./tracks.ts";
import { Button, Dropdown, type DropdownOption, ErrorText, inputStyle, SPACE, Toggle, TYPE, WEIGHT } from "./ui.tsx";

type Host = Pick<PluginSurfaceProps, "theme">;

/** The step a start now would work: the first step with work of its own for a Backlog task, else the task's own. */
function useNextStep(task: TaskView) {
  const track = useTracks().find(task.trackId);
  const step = track && findStep(track, task.stepId);
  return task.stepId === BACKLOG.id ? track?.steps.find(hasOwnWork) : step;
}

type StartChoices = { provider?: string; prompt?: string; append?: string; mode?: string; thinking?: string };

/**
 * Starts a session on the task with `choices`, and you stay where you are: the session is one click away
 * under Sessions. The toast comes in the variables, as a callback can re-render with a task that has moved on.
 */
export function useStartSession(task: { id: string }, onChanged: () => void, onStarted?: () => void) {
  const start = useRpc(taskStartSessionRpc);
  const acknowledge = useAcknowledge();
  const tracks = useTracks();
  return useMutation({
    ...ownMove(task.id),
    mutationFn: ({ acknowledgement: _, ...choices }: StartChoices & { acknowledgement?: string }) => start({ id: task.id, ...choices }),
    onSuccess: (result, { acknowledgement = "Session started" }) => {
      // The step's hooks run first: no session yet, and its agent starts after them. A hook that already
      // failed or needs you shows on the card, so there's nothing to acknowledge.
      if (result.agentId) acknowledge(acknowledgement);
      else if (result.task.wrapup?.state === "running") acknowledge(hooksRunning(stepLabel(tracks.find(result.task.trackId), result.task.stepId)));
      onStarted?.();
      onChanged();
    },
    // A failed start can leave a Backlog task in the step it entered.
    onError: () => onChanged(),
  });
}

/**
 * The one-action way on from Backlog, for Your move and the Grid's task menu: Start uses the same start as
 * New session…, Advance the same move as a drag. With no action (the task has left Backlog), `run` is a plain
 * start of the step's agent. `onLanded` is the press's own callback, so it doesn't run once the caller is gone.
 */
export function useBacklogAction(task: CardView) {
  const track = useTracks().find(task.trackId);
  const refresh = useRefreshAll();
  const start = useStartSession(task, refresh);
  const move = useDropMove();
  const leave = useLeaveCleanedUpWorkspace(task);
  const pending = start.isPending ? "Starting…" : move.isPending ? "Moving…" : undefined;
  const current = backlogAction(track, task);
  // Held while it runs: a drop's optimistic step or a poll can take the task out of Backlog mid-flight.
  const running = useRef<BacklogAction | null>(null);
  const run = (onLanded?: () => void) => {
    running.current = current;
    if (current?.kind === "advance") {
      move.mutate({ task, trackId: task.trackId, stepId: current.step.id }, { onSuccess: (result) => (leave.after(result), onLanded?.()) });
      leave.early(current.step.id === DONE.id && !!track && doneArchives(track));
    } else {
      start.mutate(current ? { acknowledgement: `Started ${current.step.name}` } : {}, { onSuccess: () => onLanded?.() });
    }
  };
  return { action: pending ? running.current : current, pending, error: start.error ?? move.error, run };
}

/** The start-session composer: provider, model, mode, effort, and a prompt added to (or replacing) the step's. */
export function SessionComposer({
  task,
  theme,
  onChanged,
  onStarted,
}: {
  task: TaskView;
  theme: Host["theme"];
  onChanged: () => void;
  onStarted?: () => void;
}) {
  const [provider, setProvider] = useState<string | undefined>(undefined);
  const [model, setModel] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<string | undefined>(undefined);
  const [thinking, setThinking] = useState<string | undefined>(undefined);
  const [prompt, setPrompt] = useState("");
  const [replacing, setReplacing] = useState(false);
  const track = useTracks().find(task.trackId);
  const nextStep = useNextStep(task);
  const agentStep = !!nextStep && isAgentStep(nextStep);
  const modes = useSessionModes({ taskId: task.id, provider });
  const models = useSessionModels({ taskId: task.id, provider });
  // Asked without a provider, the server answers with the one a start without a pick uses (decision 8).
  const defaultProvider = useSessionModes({ taskId: task.id }).data?.provider;
  // The task's step agent settings for a continues step start a fresh agent there, as a pick does (decision 17).
  const taskModels = useTaskModels(task.id, { enabled: !!nextStep?.continues });
  const stepSet = !!nextStep?.continues && !!taskModels.data?.models?.steps?.[nextStep.id];
  // Without a pick, a continues step sends to the earlier session, which keeps its own provider, model, mode and effort.
  const continuedName = !provider && nextStep?.continues && !stepSet ? stepLabel(track, nextStep.continues) : null;
  const providers = useProviders().data;
  const providerOptions = defaultedOptions(availableOptions(providers, undefined), {
    defaultId: defaultProvider,
    continuedName,
    fallback: { label: defaultProvider ? providerLabel(providers, defaultProvider) : "Default" },
  });
  const defaultModeId = modes.data?.defaultModeId ?? null;
  const providerDefaultMode = defaultModeLabel(providers, modes.data?.provider);
  const defaultModelId = models.data?.defaultModelId ?? null;
  const modelOptions = defaultedOptions(models.data?.models ?? [], {
    defaultId: defaultModelId,
    continuedName,
    fallback: { label: "Provider default" },
  });
  // Effort options are per model: those of the model the start will use.
  const effectiveModel = models.data?.models.find((m) => m.id === (model ?? defaultModelId));
  const thinkingOptions = defaultedOptions(effectiveModel?.thinking ?? [], {
    defaultId: effectiveModel?.defaultThinkingId,
    continuedName,
    fallback: { label: "Model default" },
  });
  const modeOptions = defaultedOptions(
    (modes.data?.modes ?? []).map((m) => ({ id: m.id, label: m.label.replace(/\s+mode$/i, "") })),
    { defaultId: defaultModeId, continuedName, fallback: { label: providerDefaultMode } },
  );
  const pick = (next: string | undefined) => {
    setProvider(next);
    // Model, mode and effort ids are per provider.
    setModel(undefined);
    setMode(undefined);
    setThinking(undefined);
  };
  const startSession = useStartSession(task, onChanged, onStarted);
  // Without a step prompt there's nothing to add to: the field is the whole prompt.
  const replaces = replacing || !agentStep;
  return (
    <View style={{ gap: SPACE.sm }}>
      <View style={{ flexDirection: "row", gap: SPACE.md }}>
        <Choice theme={theme} label="Provider" value={provider} onChange={pick} options={providerOptions} />
        <Choice
          theme={theme}
          label="Model"
          value={model}
          onChange={(next) => {
            setModel(next);
            setThinking(undefined); // effort ids are per model
          }}
          options={modelOptions}
          unavailable={
            models.data && models.data.models.length > 0
              ? null
              : models.isPending
                ? "Loading…"
                : `Provider default${models.data?.error ? ` (couldn't list models: ${models.data.error})` : ""}`
          }
        />
      </View>
      <View style={{ flexDirection: "row", gap: SPACE.md }}>
        <Choice
          theme={theme}
          label="Mode"
          value={mode}
          onChange={setMode}
          options={modeOptions}
          unavailable={
            modes.data && modes.data.modes.length > 0
              ? null
              : modes.isPending
                ? "Loading…"
                : `${providerDefaultMode}${modes.data?.error ? ` (couldn't list modes: ${modes.data.error})` : ""}`
          }
        />
        <Choice
          theme={theme}
          label="Effort"
          value={thinking}
          onChange={setThinking}
          options={thinkingOptions}
          unavailable={effectiveModel && effectiveModel.thinking.length > 0 ? null : models.isPending ? "Loading…" : "Model default"}
        />
      </View>
      {providers?.error ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>Couldn't list Paseo's providers: {providers.error}</Text> : null}
      {(provider || model || mode || thinking) && nextStep?.continues ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>
          Picking a provider, model, mode or effort starts a new agent instead of continuing the {stepLabel(track, nextStep.continues)} session.
        </Text>
      ) : stepSet && nextStep?.continues ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>
          This task's {nextStep.name} settings start a new agent instead of continuing the {stepLabel(track, nextStep.continues)} session.
        </Text>
      ) : null}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>{replaces ? "Prompt" : "Prompt addition"}</Text>
      <TextInput
        accessibilityLabel={replaces ? "Prompt override" : "Prompt addition"}
        placeholder={!agentStep ? (nextStep && isScriptStep(nextStep) ? "Prompt (this step runs its command, not an agent)" : "Prompt (this step has no agent)") : replacing ? "Replace the step's prompt" : "Optional: add to the step's prompt"}
        placeholderTextColor={theme.colors.foregroundMuted}
        value={prompt}
        onChangeText={setPrompt}
        multiline
        style={[inputStyle(theme), { minHeight: 96, textAlignVertical: "top" }]}
      />
      {agentStep ? <Toggle theme={theme} label="Replace the step's prompt" checked={replacing} onChange={setReplacing} /> : null}
      <Button
        theme={theme}
        kind="primary"
        fullWidth
        label="Start session"
        pending={startSession.isPending ? "Starting…" : undefined}
        onPress={() => startSession.mutate({ provider: model ? `${provider ?? models.data?.provider}/${model}` : provider, ...(prompt.trim() ? { [replaces ? "prompt" : "append"]: prompt.trim() } : {}), mode, thinking })}
      />
      <ErrorText theme={theme} error={startSession.error} />
    </View>
  );
}


/**
 * A dropdown's options where the default shows as the selection itself. Picking it leaves the
 * choice unset rather than naming it, since naming a provider, model, mode or effort would start a
 * fresh agent where the step continues one. On such a step the default reads "Same as <step>";
 * `fallback` stands in for a default that isn't among `items`.
 */
function defaultedOptions(
  items: readonly { id: string; label: string }[],
  { defaultId, hint = "default", continuedName = null, fallback }: { defaultId: string | null | undefined; hint?: string; continuedName?: string | null; fallback: { label: string; hint?: string } },
): DropdownOption[] {
  const listed = items.some((i) => i.id === defaultId);
  return [
    ...(continuedName ? [{ id: undefined, label: `Same as ${continuedName}` }] : listed ? [] : [{ id: undefined, ...fallback }]),
    ...items.map((i) => ({ id: !continuedName && i.id === defaultId ? undefined : i.id, label: i.label, hint: i.id === defaultId ? hint : undefined })),
  ];
}

/** A label over its dropdown, half the form's width; `unavailable` replaces the dropdown with muted text. */
function Choice({ theme, label, unavailable, ...dropdown }: Parameters<typeof Dropdown>[0] & { unavailable?: string | null }) {
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.meta };
  return (
    <View style={{ flex: 1, minWidth: 0, gap: SPACE.xs }}>
      <Text style={[muted, { fontWeight: WEIGHT.semibold }]}>{label}</Text>
      {unavailable ? <Text style={muted}>{unavailable}</Text> : <Dropdown theme={theme} label={label} fullWidth {...dropdown} />}
    </View>
  );
}
