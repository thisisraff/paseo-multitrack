import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import { AGENT_SETTING_KEYS, isEmptySettings, type AgentSettings } from "../../shared/agent-settings.ts";
import { useProviders, useSessionModels, useSessionModes } from "../hooks.ts";
import { providerOptions } from "../providers.ts";
import { Select } from "./fields.tsx";
import { SPACE, TYPE } from "../ui.tsx";

/**
 * Agent settings as four boxed menus, two to a row (decision 8): a provider, then that provider's model, mode and
 * effort, from the same lists as the start-session composer. Each "Default" leaves the field to what applies
 * otherwise, shown muted when `inherited` says what that is. Changing the provider clears the rest, and changing
 * the model clears the effort, since their ids belong to the provider and the model.
 */
export function AgentSettingsField({
  theme,
  /** Names the four menus for screen readers ("Review model"). */
  label = "Agent",
  settings,
  readOnly,
  onChange,
  inherited,
}: {
  theme: PluginTheme;
  label?: string;
  settings: AgentSettings | undefined;
  readOnly: boolean;
  onChange: (settings: AgentSettings | undefined) => void;
  /**
   * What these settings fall back to where they set nothing. Its provider's models and modes and its model's
   * efforts are the ones offered, so a step can change one of them without first picking a provider.
   */
  inherited?: AgentSettings;
}) {
  const own = settings?.provider;
  const provider = own ?? inherited?.provider;
  const from = inherited?.provider === provider ? inherited : undefined;
  const models = useSessionModels({ provider, enabled: !!provider });
  const modes = useSessionModes({ provider, enabled: !!provider });
  const providers = useProviders().data;
  const set = (patch: AgentSettings) => {
    const merged: AgentSettings = { provider, ...settings, ...patch };
    // In the file's key order, so an unchanged list compares equal to the file's and isn't rewritten.
    const next = Object.fromEntries(AGENT_SETTING_KEYS.filter((k) => merged[k]).map((k) => [k, merged[k]])) as AgentSettings;
    onChange(isEmptySettings(next) ? undefined : next);
  };
  // A value Paseo doesn't list (stale, or written by hand) still shows, so it can be seen and changed.
  const withCurrent = (options: { value: string; label: string }[], current: string | undefined) =>
    current && !options.some((o) => o.value === current) ? [...options, { value: current, label: current }] : options;
  const effective = models.data?.models.find((m) => m.id === (settings?.model ?? from?.model ?? models.data?.defaultModelId));
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.meta };
  const providerChoices = [{ value: "", label: "Default provider" }, ...providerOptions(providers, own).map((p) => ({ value: p.id, label: p.label }))];
  const modelChoices = withCurrent([{ value: "", label: "Default model" }, ...(models.data?.models ?? []).map((m) => ({ value: m.id, label: m.label }))], settings?.model);
  const modeChoices = withCurrent([{ value: "", label: "Default mode" }, ...(modes.data?.modes ?? []).map((m) => ({ value: m.id, label: m.label }))], settings?.mode);
  const effortChoices = withCurrent([{ value: "", label: "Default effort" }, ...(effective?.thinking ?? []).map((t) => ({ value: t.id, label: t.label }))], settings?.effort);
  const pickProvider = (p: string) => onChange(p ? { provider: p } : undefined);
  const errors = [providers?.error && `Couldn't list Paseo's providers: ${providers.error}`, models.data?.error && `Couldn't list models: ${models.data.error}`, modes.data?.error && `Couldn't list modes: ${modes.data.error}`].filter(Boolean);
  const rest = { theme, disabled: readOnly || !provider };
  return (
    <View style={{ gap: SPACE.xs }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
        <Select theme={theme} label="Provider" hint={`${label} provider`} disabled={readOnly} options={providerChoices} value={own ?? ""} inherited={inherited?.provider} onChange={pickProvider} />
        <Select {...rest} label="Model" hint={`${label} model`} options={modelChoices} value={settings?.model ?? ""} inherited={from?.model} onChange={(model) => set({ model, effort: undefined })} />
        <Select {...rest} label="Mode" hint={`${label} mode`} options={modeChoices} value={settings?.mode ?? ""} inherited={from?.mode} onChange={(mode) => set({ mode })} />
        <Select {...rest} label="Effort" hint={`${label} effort`} options={effortChoices} value={settings?.effort ?? ""} inherited={from?.effort} onChange={(effort) => set({ effort })} />
      </View>
      {errors.map((e) => (
        <Text key={e as string} style={muted}>
          {e}
        </Text>
      ))}
    </View>
  );
}
