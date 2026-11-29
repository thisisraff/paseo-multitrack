import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import { actionName } from "../../shared/done-actions.ts";
import { resetHookPrompt, resetPrompt, setStepField, setDoneAction, setHook, setHookPrompt, setPrompt, type TrackDraft } from "../../shared/track-draft.ts";
import type { ItemSelection } from "../../shared/track-flow.ts";
import type { TrackProblem } from "../../shared/track-schema.ts";
import { DONE } from "../../shared/tracks.ts";
import type { Caps } from "../platform.ts";
import { SPACE, TYPE } from "../ui.tsx";
import { Problems } from "./fields.tsx";
import { PromptField } from "./PromptField.tsx";
import { rowProblems } from "./RunOrder.tsx";
import { ScriptFields } from "./ScriptFields.tsx";
import type { Definition } from "./useTrackEditor.ts";

/** What the body says for an item with no text of its own. */
const EXPLAINED: Record<string, string> = {
  you: "You do this step yourself. The task waits here until you finish it from its card.",
  snapshot: "Where the work ended up: branch, head, PR and diff. It's always first, and reopening a task needs it.",
  "delete-branch": "Only once its PR has merged and the branch is still at the PR's head. Otherwise it leaves a note and the list carries on.",
  "archive-workspace": "Archives the task's workspace once nothing holds it: uncommitted files, unpushed commits or a running session hold it until they're gone.",
  "archive-sessions": "Archives every live session of the task. On a worktree the workspace is kept; on a main checkout the task lets go of it.",
};

/**
 * The body of the selected run order item, under the run order: a prompt editor, a command editor, or
 * a short explanation for an item with no text (your step, Snapshot, Delete the branch, Archive).
 */
export function ItemBody({
  theme,
  caps,
  base,
  draft,
  selection,
  problems,
  readOnly,
  onChange,
}: {
  theme: PluginTheme;
  caps: Caps;
  base: Definition;
  draft: TrackDraft;
  selection: ItemSelection;
  /** The selected step's (or Done's) problems. */
  problems: readonly TrackProblem[];
  readOnly: boolean;
  onChange: (update: (draft: TrackDraft) => TrackDraft) => void;
}) {
  const { colors } = theme;
  const note = (text: string, extra: readonly TrackProblem[] = []) => (
    <View style={{ gap: SPACE.sm }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.row }}>{text}</Text>
      <Problems theme={theme} problems={extra} />
    </View>
  );
  const prompt = (props: Omit<Parameters<typeof PromptField>[0], "theme" | "caps" | "draft" | "readOnly" | "templateName">) => (
    <PromptField theme={theme} caps={caps} draft={draft} readOnly={readOnly} templateName={base.template?.name} {...props} />
  );
  if (selection.stepId === DONE.id) {
    if (selection.item === "snapshot") return note(EXPLAINED.snapshot!);
    const index = draft.done.findIndex((a) => a.rowId === selection.item);
    const action = draft.done[index];
    if (!action) return null;
    const errors = rowProblems(problems, index);
    if (action.kind === "agent") {
      return prompt({ name: actionName(action), value: action.prompt, problems: errors, onChange: (text) => onChange((d) => setDoneAction(d, index, { prompt: text })), previewTarget: { doneAction: index } });
    }
    if (action.kind === "command") {
      return (
        <View style={{ gap: SPACE.sm }}>
          <ScriptFields theme={theme} label={`action ${index + 1}`} script={action} mainCheckout={draft.workspace === "main"} readOnly={readOnly} onChange={(patch) => onChange((d) => setDoneAction(d, index, patch))} />
          <Problems theme={theme} problems={errors} />
        </View>
      );
    }
    return note(EXPLAINED[action.kind] ?? "", errors);
  }
  const step = draft.steps.find((c) => c.id === selection.stepId);
  if (!step) return null;
  const hookIndex = step.before?.findIndex((h) => h.rowId === selection.item) ?? -1;
  const hook = step.before?.[hookIndex];
  if (hook) {
    const errors = rowProblems(problems, hookIndex);
    if (hook.kind === "script") {
      return (
        <View style={{ gap: SPACE.sm }}>
          <ScriptFields
            theme={theme}
            label={`hook ${hookIndex + 1}`}
            script={hook}
            mainCheckout={draft.workspace === "main"}
            readOnly={readOnly}
            // An unnamed script goes by its command, so it stays unnamed when the command changes.
            onChange={(patch) => onChange((d) => setHook(d, step.id, hookIndex, patch.command !== undefined && hook.name === hook.command ? { ...patch, name: "" } : patch))}
          />
          <Problems theme={theme} problems={errors} />
        </View>
      );
    }
    const fromTemplate = base.templateHooks[step.id]?.find((h) => h.kind === "agent" && h.name === hook.name);
    const templateText = fromTemplate?.kind === "agent" ? fromTemplate.prompt : undefined;
    return prompt({
      name: hook.name,
      value: hook.prompt,
      inherited: !!hook.inherited && templateText !== undefined,
      problems: errors,
      onChange: (text) => onChange((d) => setHookPrompt(d, step.id, hookIndex, text)),
      onReset: templateText !== undefined ? () => onChange((d) => resetHookPrompt(d, step.id, hookIndex, templateText)) : undefined,
      previewTarget: { stepId: step.id, hook: hookIndex },
    });
  }
  const own = problems.filter((p) => !/^before(\.|$)/.test(p.field ?? ""));
  if (step.script) {
    return (
      <View style={{ gap: SPACE.sm }}>
        <ScriptFields
          theme={theme}
          label={step.name}
          script={{ ...step.script, ...(step.optional ? { optional: true as const } : {}) }}
          mainCheckout={false}
          readOnly={readOnly}
          step
          // Optional is the step's own key; the command and time limit are its script's.
          onChange={({ optional, ...script }) => onChange((d) => setStepField(d, step.id, Object.keys(script).length ? { script: { ...step.script!, ...script } } : { optional }))}
        />
        <Problems theme={theme} problems={own.filter((p) => p.field === "script")} />
      </View>
    );
  }
  if (step.merge) {
    return note("Multitrack merges the task's PR here, the way Merge PR does, once every check has passed and the PR's head is the judged commit: the one every agent step leading here reported done at. Otherwise the task follows its issues route, with the reason.");
  }
  if (!step.agent) {
    const changes = step.changes ? draft.steps.find((c) => c.id === step.changes)?.name : undefined;
    return note(`${EXPLAINED.you!}${changes ? ` Request changes sends it to ${changes}.` : ""}`);
  }
  const templatePrompt = base.templatePrompts[step.id];
  return prompt({
    name: step.name,
    value: step.prompt ?? "",
    inherited: !!step.inherited,
    problems: own.filter((p) => p.field === "prompt"),
    onChange: (text) => onChange((d) => setPrompt(d, step.id, text)),
    onReset: templatePrompt !== undefined ? () => onChange((d) => resetPrompt(d, step.id, templatePrompt)) : undefined,
    previewTarget: { stepId: step.id },
  });
}
