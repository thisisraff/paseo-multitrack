import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { actionName, kindName } from "../../shared/done-actions.ts";
import { addableDoneActions, addableHooks, addDoneAction, addHook, type DraftHook, type NewHook, type TrackDraft } from "../../shared/track-draft.ts";
import { itemKey, runOrder } from "../../shared/track-flow.ts";
import type { TrackProblem } from "../../shared/track-schema.ts";
import { DONE, type PromptedHookSession } from "../../shared/tracks.ts";
import { DialogPanel, Menu, MenuItem } from "../popover.tsx";
import { Button, SPACE, TYPE, WEIGHT } from "../ui.tsx";
import { TextField } from "./fields.tsx";

/** The problems on hook or Done row `index` of a step's problems. */
export const rowProblems = (problems: readonly TrackProblem[], index: number) => problems.filter((p) => p.field === `before.${index}` || p.field?.startsWith(`before.${index}.`));

/** A hook's name: an unnamed script goes by its command. */
export function hookName(hook: DraftHook): string {
  if (hook.kind === "agent") return hook.name;
  return hook.name && hook.name !== hook.command ? hook.name : hook.command || "Script";
}

/** The badges a hook or action shows for its settings. */
export function rowBadges(of: object, mainCheckout = false): string[] {
  const row = of as { optional?: true; confirm?: true; inProject?: true; inherited?: boolean };
  return [...(row.inherited ? ["inherited"] : []), ...(row.optional ? ["optional"] : []), ...(row.confirm ? ["confirm"] : []), ...(row.inProject && !mainCheckout ? ["main checkout"] : [])];
}

/**
 * The run order (CONTEXT.md): a step's hooks, then its own work, or Done's Snapshot and actions, as
 * a wrapping row of items. Picking one shows its settings in the parameters panel and its body below.
 * + Hook and + Action add one at the end, which is selected.
 */
export function RunOrder({
  theme,
  draft,
  stepId,
  selected,
  onSelect,
  problems,
  templateHooks,
  readOnly,
  onChange,
}: {
  theme: PluginTheme;
  draft: TrackDraft;
  stepId: string;
  selected: string;
  onSelect: (item: string) => void;
  /** The step's (or Done's) problems. */
  problems: readonly TrackProblem[];
  templateHooks: readonly PromptedHookSession[];
  readOnly: boolean;
  /** Applies an edit, then selects `select` when given. */
  onChange: (next: TrackDraft, select?: string) => void;
}) {
  const { colors } = theme;
  const step = draft.steps.find((c) => c.id === stepId);
  const main = draft.workspace === "main";
  const items = runOrder(draft, stepId).map((item) => {
    if (item.kind === "hook") {
      const hook = step!.before![item.index]!;
      // Without a template hook of that name (an old deploy: true alias), there's nothing it inherits.
      const inherited = hook.kind === "agent" && !!hook.inherited && templateHooks.some((t) => t.kind === "agent" && t.name === hook.name);
      return { item, label: `Hook ${item.index + 1}: ${hookName(hook)}`, kind: hook.kind === "agent" ? "Agent" : "Script", name: hookName(hook), badges: rowBadges({ ...hook, inherited }, main), problem: rowProblems(problems, item.index) };
    }
    if (item.kind === "action") {
      const action = draft.done[item.index]!;
      return { item, label: `Action ${item.index + 1}: ${actionName(action)}`, kind: kindName(action.kind), name: actionName(action), badges: rowBadges(action, main), problem: rowProblems(problems, item.index) };
    }
    if (item.kind === "snapshot") return { item, label: "Snapshot", kind: "Snapshot", name: "Snapshot", badges: ["always first"], problem: [] };
    const own = problems.filter((p) => !/^before(\.|$)/.test(p.field ?? ""));
    return { item, label: item.label, kind: item.label, name: item.label, badges: [], problem: own };
  });
  // A new row is the one whose id the draft didn't have.
  const added = (next: TrackDraft) => {
    const ids = new Set(runOrder(draft, stepId).map(itemKey));
    return runOrder(next, stepId).map(itemKey).find((k) => !ids.has(k));
  };
  const add = (next: TrackDraft) => onChange(next, added(next));
  return (
    <View style={{ gap: SPACE.sm }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, fontWeight: WEIGHT.semibold, textTransform: "uppercase", letterSpacing: 0.5 }}>Run order</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE.sm }}>
        {items.map(({ item, label, kind, name, badges, problem }, i) => {
          const key = itemKey(item);
          const isSelected = key === selected;
          const error = problem.some((p) => p.severity === "error");
          return (
            <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
              {i > 0 ? <Text style={{ color: colors.foregroundMuted }}>→</Text> : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={label}
                aria-current={isSelected}
                onPress={() => onSelect(key)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: SPACE.xs,
                  paddingHorizontal: SPACE.md,
                  paddingVertical: SPACE.sm,
                  borderRadius: 8,
                  borderWidth: isSelected ? 2 : 1,
                  borderColor: isSelected ? colors.accent : colors.border,
                  backgroundColor: item.kind === "snapshot" ? colors.surface0 : colors.surface1,
                }}
              >
                <Text style={{ color: colors.foreground, fontWeight: WEIGHT.semibold, fontSize: TYPE.row }}>{kind}</Text>
                {name !== kind ? <Text style={{ color: colors.foreground, fontSize: TYPE.row }}>{name}</Text> : null}
                {badges.map((badge) => (
                  <Text key={badge} style={{ color: colors.foregroundMuted, fontSize: TYPE.small, paddingHorizontal: SPACE.xs, borderRadius: 4, borderWidth: 1, borderColor: colors.border }}>
                    {badge}
                  </Text>
                ))}
                {error ? <Icon name="TriangleAlert" size={12} color={colors.statusDanger} /> : null}
              </Pressable>
            </View>
          );
        })}
        {readOnly ? null : stepId === DONE.id ? (
          <AddAction theme={theme} workspace={draft.workspace} onAdd={(kind) => add(addDoneAction(draft, kind))} />
        ) : step ? (
          <AddHook theme={theme} removed={addableHooks(step, templateHooks)} onAdd={(hook) => add(addHook(draft, stepId, hook, templateHooks))} />
        ) : null}
      </View>
      {stepId === DONE.id && draft.done.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{main ? "No actions: Done runs nothing." : "No actions: Done only takes the snapshot, and the workspace is kept."}</Text> : null}
    </View>
  );
}

/** A ready-made hook (FEAT-377): what it runs, which you finish by naming it. */
const READY_MADE = [
  { kind: "project-prompt", label: "Agent on a project prompt", field: "Name of the project prompt", note: "An optional agent with the prompt {prompts.<name>} from the project file." },
  { kind: "project-command", label: "Project command", field: "Name of the project command", note: "An optional script that runs {commands.<name>} from the project file." },
] as const;

/** + Hook: an agent or a script, a ready-made hook (then its name), or a template hook the step no longer has. */
function AddHook({ theme, removed, onAdd }: { theme: PluginTheme; removed: readonly PromptedHookSession[]; onAdd: (hook: NewHook) => void }) {
  const anchor = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const [ready, setReady] = useState<(typeof READY_MADE)[number] | null>(null);
  const [name, setName] = useState("");
  const pick = (hook: NewHook) => {
    setOpen(false);
    onAdd(hook);
  };
  const close = () => {
    setReady(null);
    setName("");
  };
  return (
    <View ref={anchor}>
      <Button theme={theme} kind="quiet" label="+ Hook" onPress={() => setOpen(true)} />
      {open ? (
        <Menu theme={theme} label="Add a hook" anchor={anchor} onClose={() => setOpen(false)}>
          <MenuItem theme={theme} label="Agent" onPress={() => pick({ kind: "agent" })} />
          <MenuItem theme={theme} label="Script" onPress={() => pick({ kind: "script" })} />
          {READY_MADE.map((r) => (
            <MenuItem
              key={r.kind}
              theme={theme}
              label={r.label}
              onPress={() => {
                setOpen(false);
                setReady(r);
              }}
            />
          ))}
          {removed.map((h) => (
            <MenuItem key={`${h.kind}:${h.name}`} theme={theme} label={`${h.name} (template)`} onPress={() => pick({ kind: "template", name: h.name })} />
          ))}
        </Menu>
      ) : null}
      {ready ? (
        <DialogPanel theme={theme} label={ready.label} anchor={anchor} width={320} onClose={close}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{ready.note}</Text>
          <TextField theme={theme} label={ready.field} value={name} placeholder="deploy" onChange={setName} />
          <View style={{ flexDirection: "row", gap: SPACE.sm }}>
            <Button
              theme={theme}
              kind="primary"
              label="Add"
              hint="Add the hook"
              disabled={!name.trim()}
              onPress={() => {
                onAdd({ kind: ready.kind, name: name.trim() });
                close();
              }}
            />
            <Button theme={theme} label="Cancel" onPress={close} />
          </View>
        </DialogPanel>
      ) : null}
    </View>
  );
}

/** + Action: Done's built-in actions the track's workspace can use, an agent, or a command. */
function AddAction({ theme, workspace, onAdd }: { theme: PluginTheme; workspace: "worktree" | "main"; onAdd: (kind: ReturnType<typeof addableDoneActions>[number]) => void }) {
  const anchor = useRef<View>(null);
  const [open, setOpen] = useState(false);
  return (
    <View ref={anchor}>
      <Button theme={theme} kind="quiet" label="+ Action" onPress={() => setOpen(true)} />
      {open ? (
        <Menu theme={theme} label="Add an action" anchor={anchor} onClose={() => setOpen(false)}>
          {addableDoneActions(workspace).map((kind) => (
            <MenuItem
              key={kind}
              theme={theme}
              label={kindName(kind)}
              onPress={() => {
                setOpen(false);
                onAdd(kind);
              }}
            />
          ))}
        </Menu>
      ) : null}
    </View>
  );
}
