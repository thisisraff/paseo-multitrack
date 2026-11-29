import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import { AGENT_SETTING_KEYS } from "../../shared/agent-settings.ts";
import { OUTCOME_KINDS, type OutcomeKind } from "../../shared/ball.ts";
import { kindName } from "../../shared/done-actions.ts";
import { moveDoneAction, moveHook, removeDoneAction, removeHook, setStepField, setDoneAction, setHook, setKind, type DraftStep, type TrackDraft } from "../../shared/track-draft.ts";
import type { ItemSelection } from "../../shared/track-flow.ts";
import type { TrackProblem } from "../../shared/track-schema.ts";
import { DONE } from "../../shared/tracks.ts";
import { Checkbox, LinkButton, SPACE, TYPE, WEIGHT } from "../ui.tsx";
import { AgentSettingsField } from "./AgentSettingsField.tsx";
import { Field, GroupTitle, Problems, PropertyRow, TextField } from "./fields.tsx";
import { hookName } from "./RunOrder.tsx";

type Update = (update: (draft: TrackDraft) => TrackDraft) => void;

/** What each outcome kind means, for its route row. */
const ROUTE_LABELS: Record<OutcomeKind, { label: string; meaning: string }> = {
  done: { label: "Done", meaning: "finished its work" },
  question: { label: "Question", meaning: "needs your answer" },
  blocked: { label: "Blocked", meaning: "can't continue" },
  issues: { label: "Issues", meaning: "found blockers" },
};

/**
 * The parameters panel (CONTEXT.md): the selected step's settings as "label › value" rows, with the
 * selected hook's or Done action's own settings first. A step's id stays as created.
 */
export function ParametersPanel({
  theme,
  draft,
  selection,
  problems,
  templatePrompt,
  readOnly,
  onChange,
}: {
  theme: PluginTheme;
  draft: TrackDraft;
  selection: ItemSelection;
  /** The selected step's (or Done's) problems. */
  problems: readonly TrackProblem[];
  /** The template's prompt for this step id, which an agent step starts from. */
  templatePrompt: string | undefined;
  readOnly: boolean;
  onChange: Update;
}) {
  const { colors } = theme;
  const muted = { color: colors.foregroundMuted, fontSize: TYPE.meta };
  if (selection.stepId === DONE.id) {
    return (
      <View style={{ gap: SPACE.md }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>End of the track</Text>
        <Text style={{ color: colors.foreground, fontSize: TYPE.title, fontWeight: WEIGHT.semibold }}>Done</Text>
        {selection.item === "snapshot" ? (
          <Text style={muted}>Snapshot. Always first. Worktree tracks only.</Text>
        ) : (
          <ActionSettings theme={theme} draft={draft} rowId={selection.item} readOnly={readOnly} onChange={onChange} />
        )}
        <GroupTitle theme={theme} title="When a task arrives" />
        <Text style={muted}>What happens, in order, when a task reaches Done. The list stops at an action that fails, is held or needs you; the card then offers Retry, Skip or Open session.</Text>
        {/* An action's own problems show on its row; the rest have no other place in the editor. */}
        <Problems theme={theme} problems={problems.filter((p) => !p.field?.startsWith("before."))} />
      </View>
    );
  }
  const index = draft.steps.findIndex((c) => c.id === selection.stepId);
  const step = draft.steps[index];
  if (!step) return null;
  const at = (field: string) => problems.filter((p) => p.field === field || p.field?.startsWith(`${field}.`));
  const set = (patch: Partial<Omit<DraftStep, "id">>) => onChange((d) => setStepField(d, step.id, patch));
  const others = draft.steps.filter((c) => c.id !== step.id);
  const kind = step.merge ? "merge" : step.script ? "script" : step.agent ? "agent" : "human";
  const continued = step.continues ? draft.steps.find((c) => c.id === step.continues) : undefined;
  const hookIndex = step.before?.findIndex((h) => h.rowId === selection.item) ?? -1;
  return (
    <View style={{ gap: SPACE.sm }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>
        {`Step ${index + 1} of ${draft.steps.length} · ${step.id}`}
      </Text>
      <Field theme={theme} label="Name" problems={[...at("name"), ...at("id")]}>
        <TextField theme={theme} label="Step name" value={step.name} disabled={readOnly} onChange={(name) => set({ name })} />
      </Field>
      {hookIndex >= 0 ? <HookSettings theme={theme} step={step} index={hookIndex} readOnly={readOnly} onChange={onChange} /> : null}
      <GroupTitle theme={theme} title="Step" />
      <PropertyRow
        theme={theme}
        label="Runs"
        disabled={readOnly}
        options={[
          { value: "agent", label: "Agent" },
          { value: "script", label: "Script" },
          { value: "human", label: "You" },
          // Only a track that merges on its own may have one; a merge step left after turning that off still shows what it is.
          ...(draft.merges || step.merge ? [{ value: "merge" as const, label: "Merge" }] : []),
        ]}
        value={kind}
        onChange={(next) => onChange((d) => setKind(d, step.id, next, templatePrompt))}
        problems={[...at("script"), ...at("merge")]}
      />
      {kind === "agent" ? (
        <>
          <PropertyRow
            theme={theme}
            label="Moves on"
            disabled={readOnly}
            options={[
              { value: "auto", label: "Automatic" },
              { value: "approve", label: "You approve" },
            ]}
            value={step.exit === "approve" ? "approve" : "auto"}
            onChange={(exit) => set({ exit })}
            problems={at("exit")}
          />
          <PropertyRow
            theme={theme}
            label="Session"
            disabled={readOnly}
            options={[{ value: "", label: "New agent" }, ...others.filter((c) => c.agent || c.id === step.continues).map((c) => ({ value: c.id, label: `Continue ${c.name}` }))]}
            value={step.continues ?? ""}
            onChange={(continues) => set({ continues: continues || undefined })}
            problems={at("continues")}
          />
          {step.continues === undefined ? (
            <Field theme={theme} label="Agent" problems={AGENT_SETTING_KEYS.flatMap(at)}>
              <AgentSettingsField theme={theme} settings={step.agentSettings} readOnly={readOnly} onChange={(agentSettings) => set({ agentSettings })} />
            </Field>
          ) : (
            <Text style={muted}>Agent: uses {continued?.name ?? step.continues}'s agent</Text>
          )}
        </>
      ) : kind === "human" ? (
        <PropertyRow
          theme={theme}
          label="Request changes"
          disabled={readOnly}
          options={[{ value: "", label: "None" }, ...others.filter((c) => c.agent || c.id === step.changes).map((c) => ({ value: c.id, label: `Send to ${c.name}` }))]}
          value={step.changes ?? ""}
          onChange={(changes) => set({ changes: changes || undefined })}
          problems={at("changes")}
        />
      ) : null}
      {kind === "agent" || (kind === "human" && step.before?.length) ? (
        <View style={{ gap: SPACE.xs }}>
          <Checkbox theme={theme} label="Optional" checked={!!step.optional} onChange={(optional) => !readOnly && set({ optional: optional ? true : undefined })} />
          <Text style={muted}>{kind === "agent" ? "The step is skipped when its prompt needs a project command the project lacks." : "The step is skipped when every one of its hooks was skipped."}</Text>
        </View>
      ) : null}
      <GroupTitle theme={theme} title={kind === "human" ? "When you finish it" : kind === "merge" ? "When it merges, or doesn't" : "When it reports"} />
      <Routes theme={theme} draft={draft} step={step} readOnly={readOnly} problems={at("routes")} onChange={(routes) => set({ routes })} />
      <Problems theme={theme} problems={problems.filter((p) => p.field === "before" || p.field === "after" || p.field?.startsWith("after."))} />
    </View>
  );
}

/** One route row per outcome kind the step can end with, each opening a menu of targets. */
function Routes({
  theme,
  draft,
  step,
  readOnly,
  problems,
  onChange,
}: {
  theme: PluginTheme;
  draft: TrackDraft;
  step: DraftStep;
  readOnly: boolean;
  problems: readonly TrackProblem[];
  onChange: (routes: DraftStep["routes"]) => void;
}) {
  const targets = [{ id: "backlog", name: "Backlog" }, ...draft.steps.filter((c) => c.id !== step.id), { id: "done", name: "Done" }];
  // A step you finish yourself only ends done. A script ends done (exit 0) or issues; a question or blocked route the
  // file already sets stays, so it can be cleared.
  // A merge step ends done, or issues when it doesn't merge.
  const kinds: readonly OutcomeKind[] = step.agent ? OUTCOME_KINDS : step.script || step.merge ? OUTCOME_KINDS.filter((k) => k === "done" || k === "issues" || step.routes?.[k] !== undefined) : ["done"];
  return (
    <View style={{ gap: SPACE.xs }}>
      {kinds.map((kind) => {
        const current = step.routes?.[kind];
        return (
          <View key={kind}>
            <PropertyRow
              theme={theme}
              label={ROUTE_LABELS[kind].label}
              meaning={ROUTE_LABELS[kind].meaning}
              disabled={readOnly}
              options={[
                { value: "", label: kind === "done" ? "Next step" : "Stay (needs you)" },
                ...targets.filter((t) => t.id !== step.id || current === t.id).map((t) => ({ value: t.id, label: t.name })),
                ...(current && !targets.some((t) => t.id === current) ? [{ value: current, label: current }] : []),
              ]}
              value={current ?? ""}
              onChange={(target) => {
                const { [kind]: _, ...rest } = step.routes ?? {};
                const routes = target ? { ...rest, [kind]: target } : rest;
                onChange(Object.keys(routes).length ? routes : undefined);
              }}
            />
          </View>
        );
      })}
      {step.script ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>Exit 0 is done; any other exit code is issues.</Text> : null}
      <Problems theme={theme} problems={problems} />
    </View>
  );
}

/** ↑ ↓ and Remove for the selected hook or action. */
function RowControls({ theme, name, index, count, readOnly, onMove, onRemove }: { theme: PluginTheme; name: string; index: number; count: number; readOnly: boolean; onMove: (delta: -1 | 1) => void; onRemove: () => void }) {
  if (readOnly) return null;
  return (
    <View style={{ flexDirection: "row", gap: SPACE.md }}>
      {index > 0 ? <LinkButton theme={theme} label="↑" hint={`Move ${name} up`} onPress={() => onMove(-1)} /> : null}
      {index < count - 1 ? <LinkButton theme={theme} label="↓" hint={`Move ${name} down`} onPress={() => onMove(1)} /> : null}
      <LinkButton theme={theme} label="Remove" hint={`Remove ${name}`} onPress={onRemove} />
    </View>
  );
}

/** The selected hook's own settings: its name, an agent's optional and agent settings, then ↑ ↓ and Remove. */
function HookSettings({ theme, step, index, readOnly, onChange }: { theme: PluginTheme; step: DraftStep; index: number; readOnly: boolean; onChange: Update }) {
  const hook = step.before![index]!;
  const set = (patch: Partial<Record<string, unknown>>) => onChange((d) => setHook(d, step.id, index, patch));
  const name = hookName(hook);
  return (
    <View style={{ gap: SPACE.sm, padding: SPACE.md, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border }}>
      <GroupTitle theme={theme} title={`Hook ${index + 1} · ${hook.kind === "agent" ? "Agent" : "Script"}`} />
      <Field theme={theme} label="Name">
        {hook.kind === "script" ? (
          <TextField theme={theme} label={`Name of hook ${index + 1}`} value={hook.name === hook.command ? "" : hook.name} placeholder={hook.command || "Lint"} disabled={readOnly} onChange={(name) => set({ name })} />
        ) : (
          <TextField theme={theme} label={`Name of hook ${index + 1}`} value={hook.name} disabled={readOnly} onChange={(name) => set({ name })} />
        )}
      </Field>
      {hook.kind === "agent" ? (
        <>
          <Checkbox theme={theme} label="Optional: skipped when its prompt uses a project prompt or command the project lacks" checked={!!hook.optional} onChange={(optional) => !readOnly && set({ optional: optional ? true : undefined })} />
          <Field theme={theme} label={`${hook.name} agent`}>
            <AgentSettingsField theme={theme} label={`${hook.name} agent`} settings={hook.agentSettings} readOnly={readOnly} onChange={(agentSettings) => set({ agentSettings })} />
          </Field>
        </>
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>Its command, time limit and flags are on the right.</Text>
      )}
      <RowControls theme={theme} name={name} index={index} count={step.before!.length} readOnly={readOnly} onMove={(delta) => onChange((d) => moveHook(d, step.id, index, delta))} onRemove={() => onChange((d) => removeHook(d, step.id, index))} />
    </View>
  );
}

/** The selected Done action's own settings, then ↑ ↓ and Remove. */
function ActionSettings({ theme, draft, rowId, readOnly, onChange }: { theme: PluginTheme; draft: TrackDraft; rowId: string; readOnly: boolean; onChange: Update }) {
  const index = draft.done.findIndex((a) => a.rowId === rowId);
  const action = draft.done[index];
  if (!action) return null;
  const set = (patch: Partial<Record<string, unknown>>) => onChange((d) => setDoneAction(d, index, patch));
  const name = action.name?.trim() || kindName(action.kind);
  return (
    <View style={{ gap: SPACE.sm, padding: SPACE.md, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border }}>
      <GroupTitle theme={theme} title={`Action ${index + 1} · ${kindName(action.kind)}`} />
      <Field theme={theme} label="Name">
        <TextField theme={theme} label={`Name of action ${index + 1}`} value={action.name ?? ""} placeholder={kindName(action.kind)} disabled={readOnly} onChange={(text) => set({ name: text.trim() ? text : undefined })} />
      </Field>
      {action.kind === "delete-branch" ? (
        <View style={{ gap: SPACE.xs }}>
          <Checkbox theme={theme} label="Delete the local branch" checked={action.local} onChange={(local) => !readOnly && set({ local })} />
          <Checkbox theme={theme} label="Delete the remote branch" checked={action.remote} onChange={(remote) => !readOnly && set({ remote })} />
        </View>
      ) : null}
      {action.kind === "agent" ? (
        <>
          <Checkbox theme={theme} label="Optional: skipped when its prompt uses a project prompt or command the project lacks" checked={!!action.optional} onChange={(optional) => !readOnly && set({ optional: optional ? true : undefined })} />
          <Field theme={theme} label="Agent">
            <AgentSettingsField theme={theme} settings={action.agentSettings} readOnly={readOnly} onChange={(agentSettings) => set({ agentSettings })} />
          </Field>
        </>
      ) : null}
      {action.kind === "command" ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>Its command, time limit and flags are on the right.</Text> : null}
      <RowControls theme={theme} name={name} index={index} count={draft.done.length} readOnly={readOnly} onMove={(delta) => onChange((d) => moveDoneAction(d, index, delta))} onRemove={() => onChange((d) => removeDoneAction(d, index))} />
    </View>
  );
}
