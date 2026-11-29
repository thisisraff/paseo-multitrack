// What `@getpaseo/plugin/client/ui` resolves to in client tests: its settings rows, as plain elements
// named by their labels. The real module is empty at runtime because the Paseo host supplies them.
// Typed as the real exports, like `client.tsx`.
import type * as Sdk from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";

export const SettingsSection: typeof Sdk.SettingsSection = ({ title, children }) => (
  <View>
    <Text>{title}</Text>
    {children}
  </View>
);
export const SettingsGroup = SettingsSection;

export const SettingsRow: typeof Sdk.SettingsRow = ({ label, hint, error, children }) => (
  <View>
    <Text>{label}</Text>
    {hint ? <Text>{hint}</Text> : null}
    {error ? <Text>{error}</Text> : null}
    {children}
  </View>
);

export const SettingsAction: typeof Sdk.SettingsAction = ({ actionLabel, onPress, disabled, ...row }) => (
  <SettingsRow {...row}>
    <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress}>
      <Text>{actionLabel}</Text>
    </Pressable>
  </SettingsRow>
);

export const SettingsSwitch: typeof Sdk.SettingsSwitch = ({ value, onValueChange, disabled, ...row }) => (
  <SettingsRow {...row}>
    <Pressable accessibilityRole="switch" aria-checked={value} aria-label={row.label} disabled={disabled} onPress={() => onValueChange(!value)} />
  </SettingsRow>
);

export const SettingsSelect: typeof Sdk.SettingsSelect = ({ value, options, onValueChange, disabled, ...row }) => (
  <SettingsRow {...row}>
    <select aria-label={row.label} value={value} disabled={disabled} onChange={(e) => onValueChange((e.target as unknown as { value: typeof value }).value)}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  </SettingsRow>
);

export const WorkspaceRowBadge: typeof Sdk.WorkspaceRowBadge = ({ label, tone, accessibilityLabel }) => (
  <span aria-label={accessibilityLabel} data-tone={tone}>
    {label}
  </span>
);
