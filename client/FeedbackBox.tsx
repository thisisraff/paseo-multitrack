import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useState, type MutableRefObject } from "react";
import { TextInput } from "react-native";
import { useDebouncedValue } from "./hooks.ts";
import { inputStyle } from "./ui.tsx";

/** How long typing has to pause before the form around the feedback box catches up. */
const FEEDBACK_SETTLE_MS = 100;

/**
 * The feedback text box. Typing re-renders only this; `onSettled` gets the text once typing has
 * paused for FEEDBACK_SETTLE_MS, and `latest` always holds what's in the box. Re-keyed to set it.
 */
export function FeedbackBox({
  seed,
  placeholder,
  maxLength,
  theme,
  latest,
  onSettled,
}: {
  seed: string;
  placeholder: string;
  maxLength?: number;
  theme: PluginTheme;
  latest: MutableRefObject<string>;
  onSettled: (text: string) => void;
}) {
  const [text, setText] = useState(seed);
  const settled = useDebouncedValue(text, FEEDBACK_SETTLE_MS);
  useEffect(() => onSettled(settled), [settled, onSettled]);
  return (
    <TextInput
      accessibilityLabel="Requested changes"
      placeholder={placeholder}
      maxLength={maxLength}
      placeholderTextColor={theme.colors.foregroundMuted}
      value={text}
      onChangeText={(next) => {
        latest.current = next;
        setText(next);
      }}
      multiline
      style={[inputStyle(theme), { minHeight: 60, textAlignVertical: "top" }]}
    />
  );
}
