import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { settingsLabel, type AgentSettings, type TaskModels } from "../shared/agent-settings.ts";
import type { TaskView } from "../shared/rpc.ts";
import { DONE, isAgentStep, type Step } from "../shared/tracks.ts";
import { useSetTaskModels, useTaskModels } from "./hooks.ts";
import { AgentSettingsField } from "./tracks-editor/AgentSettingsField.tsx";
import { useTracks } from "./tracks.ts";
import { DisclosureRow, ErrorText, LinkButton, SPACE, StatusMark, TYPE, WEIGHT } from "./ui.tsx";

/** What a step would start with, where that is known, or why it couldn't be told. */
type Use = AgentSettings | { error: string } | undefined;

/**
 * The task's Models section (CONTEXT.md): a card for its task-wide agent settings (All steps), then one row per
 * agent step of its track, in track order, saying what that step would start with and whether that is its own.
 * A row opens its step agent settings in place. Read-only on Done and archived tasks, as the definition is.
 */
export function ModelsSection({ task, theme }: { task: TaskView; theme: PluginTheme }) {
  const [open, setOpen] = useState(false);
  const track = useTracks().find(task.trackId);
  // Fetched only while open: what a step would use asks Paseo for its models.
  const query = useTaskModels(task.id, { enabled: open });
  const save = useSetTaskModels(task.id);
  const readOnly = task.stepId === DONE.id || !!task.archivedAt;
  const models = query.data?.models ?? null;
  const steps = track?.steps.filter(isAgentStep) ?? [];
  const at = track?.steps.findIndex((c) => c.id === task.stepId) ?? -1;
  return (
    <DisclosureRow theme={theme} title="Models" summary={query.data ? modelsSummary(models, steps) : null} onToggle={setOpen}>
      {/* Rendered only while open, so a closed section adds no rows to the page. */}
      {open ? (
        <View testID="task-models" style={{ gap: SPACE.md }}>
          <ErrorText theme={theme} error={query.error} />
          <ErrorText theme={theme} error={save.error} />
          {query.isPending ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>Loading…</Text> : null}
          {/* Only once loaded: an edit to empty boxes would save over the task's settings. */}
          {query.data ? (
            <ModelsEditor
              theme={theme}
              steps={steps}
              models={models}
              uses={(step) => query.data.uses[step.id]}
              progress={(step) => (readOnly || track!.steps.indexOf(step) < at ? "done" : track!.steps.indexOf(step) === at ? "now" : "todo")}
              readOnly={readOnly}
              onChange={(step, settings) => save.mutate({ step, settings: settings ?? null })}
            />
          ) : null}
        </View>
      ) : null}
    </DisclosureRow>
  );
}

/**
 * The All steps card and the step rows, for a task (its Models section) or one being written (the New Task form).
 * `uses` says what a step would start with; `progress` where the task is, for the row's mark.
 */
export function ModelsEditor({
  theme,
  steps,
  models,
  uses,
  progress = () => "todo",
  readOnly = false,
  onChange,
}: {
  theme: PluginTheme;
  steps: Step[];
  models: TaskModels | null;
  uses: (step: Step) => Use;
  progress?: (step: Step) => "done" | "now" | "todo";
  readOnly?: boolean;
  /** `step` null is All steps; undefined settings clear them. */
  onChange: (step: string | null, settings: AgentSettings | undefined) => void;
}) {
  const { colors } = theme;
  const [openStep, setOpenStep] = useState<string | null>(null);
  const muted = { color: colors.foregroundMuted, fontSize: TYPE.meta };
  const card = { borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surface1 };
  const base = models?.all ? "All steps" : "track settings";
  return (
    <>
      <View style={[card, { padding: SPACE.md, gap: SPACE.sm }]}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", columnGap: SPACE.sm }}>
          <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.semibold }}>All steps</Text>
          <Text style={muted}>Every agent step of this task, unless a step sets its own</Text>
        </View>
        <AgentSettingsField theme={theme} label="All steps" settings={models?.all} readOnly={readOnly} onChange={(s) => onChange(null, s)} />
      </View>
      {steps.length ? (
        <View style={[card, { overflow: "hidden" }]}>
          {steps.map((step, i) => {
            const use = uses(step);
            const set = models?.steps?.[step.id];
            const expanded = openStep === step.id;
            const state = progress(step);
            return (
              <View key={step.id} style={{ borderTopWidth: i ? 1 : 0, borderTopColor: colors.border }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${step.name} settings`}
                  aria-expanded={expanded}
                  onPress={() => setOpenStep(expanded ? null : step.id)}
                  style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.sm, minHeight: 44, paddingHorizontal: SPACE.md, opacity: pressed ? 0.6 : 1 })}
                >
                  {state === "done" ? <StatusMark theme={theme} tone="done" /> : <Icon name={state === "now" ? "CircleDot" : "Circle"} size={14} color={state === "now" ? colors.foreground : colors.foregroundMuted} />}
                  <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium }}>{step.name}</Text>
                  <View style={{ borderWidth: 1, borderColor: set ? colors.accent : colors.border, borderRadius: 999, paddingHorizontal: SPACE.sm }}>
                    <Text style={{ color: set ? colors.accent : colors.foregroundMuted, fontSize: TYPE.small }}>{set ? "Own settings" : `From ${base}`}</Text>
                  </View>
                  <Text style={[muted, { flex: 1, textAlign: "right" }, set ? { color: colors.foreground } : null]} numberOfLines={1}>
                    {!use ? (set ? settingsLabel(set) : "") : "error" in use ? `Couldn't tell what it uses: ${use.error}` : settingsLabel(use)}
                  </Text>
                  <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
                </Pressable>
                {expanded ? (
                  <View style={{ gap: SPACE.sm, paddingHorizontal: SPACE.md, paddingBottom: SPACE.md }}>
                    <AgentSettingsField theme={theme} label={step.name} settings={set} readOnly={readOnly} inherited={use && !("error" in use) ? use : undefined} onChange={(s) => onChange(step.id, s)} />
                    {readOnly ? null : set ? (
                      <View style={{ alignItems: "flex-end" }}>
                        <LinkButton muted theme={theme} label={`Reset to ${base}`} hint={`Reset ${step.name} to ${base}`} onPress={() => onChange(step.id, undefined)} />
                      </View>
                    ) : (
                      <Text style={muted}>Change a field to give {step.name} its own settings.</Text>
                    )}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </>
  );
}

/** "All steps: claude/opus · Review: claude/haiku", or "Track settings" when nothing is set. */
function modelsSummary(models: TaskModels | null, steps: Step[]): string {
  const parts = [
    ...(models?.all ? [`All steps: ${settingsLabel(models.all)}`] : []),
    ...steps.flatMap((c) => (models?.steps?.[c.id] ? [`${c.name}: ${settingsLabel(models.steps[c.id]!)}`] : [])),
  ];
  return parts.join(" · ") || "Track settings";
}
