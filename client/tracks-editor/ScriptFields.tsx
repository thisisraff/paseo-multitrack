import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import { DEFAULT_COMMAND_TIMEOUT_MINUTES } from "../../shared/done-actions.ts";
import { Checkbox, SPACE, TYPE } from "../ui.tsx";
import { Field, TextField, type InsertText } from "./fields.tsx";
import { InsertMenu } from "./PromptField.tsx";
import { COMMAND_CHIP } from "../../shared/prompt-placeholders.ts";
import { useRef } from "react";

/** A script's settings, as a step hook and a Done command both have them. */
export interface ScriptSettings {
  command: string;
  timeoutMinutes?: number;
  optional?: true;
  confirm?: true;
  inProject?: true;
}

/**
 * A script row's editor (FEAT-377): its command, time limit, and whether it's optional, waits for
 * your confirmation, and runs in the main checkout. On a main-checkout track every script runs
 * there, so that box shows ticked and can't change, and nothing is written for it.
 */
export function ScriptFields({
  theme,
  label,
  script,
  mainCheckout,
  readOnly,
  onChange,
  step = false,
}: {
  theme: PluginTheme;
  /** Whose fields these are, for their labels: "action 2" gives "Command of action 2". */
  label: string;
  script: ScriptSettings;
  mainCheckout: boolean;
  readOnly: boolean;
  /** `undefined` removes a setting. */
  onChange: (patch: { [K in keyof ScriptSettings]?: ScriptSettings[K] | undefined }) => void;
  /** A script step's own command (FEAT-390): it runs unattended in the task's workspace, so it has no confirm or main checkout. */
  step?: boolean;
}) {
  const { colors } = theme;
  const insert = useRef<InsertText | null>(null);
  const flag = (key: "optional" | "confirm" | "inProject") => (checked: boolean) => !readOnly && onChange({ [key]: checked ? true : undefined });
  return (
    <View style={{ gap: SPACE.sm }}>
      <Field theme={theme} label="Command">
        {/* A script's command can use only a project command, so its Insert menu holds the one Project placeholder that works there. */}
        {readOnly ? null : (
          <View style={{ flexDirection: "row" }}>
            <InsertMenu theme={theme} chips={[COMMAND_CHIP]} onInsert={(chip) => insert.current?.(chip.text, chip.select)} />
          </View>
        )}
        <TextField theme={theme} label={`Command of ${label}`} value={script.command} placeholder="npm run changelog" disabled={readOnly} insertRef={insert} onChange={(command) => onChange({ command })} />
      </Field>
      <Field theme={theme} label="Time limit (minutes)">
        <TextField
          theme={theme}
          label={`Time limit of ${label}`}
          value={String(script.timeoutMinutes ?? DEFAULT_COMMAND_TIMEOUT_MINUTES)}
          disabled={readOnly}
          onChange={(text) => onChange({ timeoutMinutes: Number.parseInt(text, 10) || 0 })}
        />
      </Field>
      <View style={{ gap: SPACE.xs }}>
        <Checkbox theme={theme} label="Optional: skipped when the project lacks a command it uses" checked={!!script.optional} onChange={flag("optional")} />
        {step ? null : (
          <>
            <Checkbox theme={theme} label="Confirm: waits for you to confirm the exact command" checked={!!script.confirm} onChange={flag("confirm")} />
            <Checkbox
              theme={theme}
              label={mainCheckout ? "Runs in the main checkout (every script on a main-checkout track does)" : "Runs in the main checkout, one per project at a time"}
              checked={mainCheckout || !!script.inProject}
              onChange={mainCheckout ? () => {} : flag("inProject")}
            />
          </>
        )}
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>
        {step
          ? "Runs with /bin/sh in the task's worktree (a main-checkout track: the checkout), with the MULTITRACK_* variables a deploy gets. Exit 0 is done; any other exit code is issues."
          : "Runs with /bin/sh in the task's worktree (a main-checkout track: the checkout), with the MULTITRACK_* variables a deploy gets. Exit 0 carries on."}
      </Text>
    </View>
  );
}
