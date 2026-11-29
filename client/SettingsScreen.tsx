import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { clearSessionDefault, setSessionDefault, type SessionValues } from "../shared/settings.ts";
import { useHostSettings, useProviders, useSessionModels, useSessionModes } from "./hooks.ts";
import { defaultModeLabel, isAvailable, providerLabel, readyProviders, UNATTENDED_HINT, type ProviderList } from "./providers.ts";
import { ProjectFilesSection } from "./ProjectFilesSection.tsx";
import { useWidth } from "./remembered.ts";
import { Compact, Dropdown, LinkButton, SPACE, Tag, TYPE, WEIGHT, type DropdownOption } from "./ui.tsx";

type Settings = { values: SessionValues; saving: boolean; save(values: SessionValues): void };
type Field = "model" | "mode" | "effort";
/** An amber line under a provider's row; `clear` removes the saved value it names. */
type Note = { text: string; clear?: () => void; clearHint?: string };

// Below this width the table's four columns get too narrow for their choices, so each provider stacks.
const TABLE_MIN_WIDTH = 560;
const FIELDS: { field: Field; title: string }[] = [
  { field: "model", title: "Model" },
  { field: "mode", title: "Mode" },
  { field: "effort", title: "Effort" },
];

export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const host = useHostSettings();
  const { saving, saveError } = host;
  // One save at a time, so its error shows in the card whose save failed.
  const [lastSave, setLastSave] = useState<"sessions" | "merge">("sessions");
  const loaded = host.query.data;
  // Polled while Paseo is still discovering providers, so the table fills in without a reopen.
  const providers = useProviders({ poll: true });
  const list = providers.data;
  const { colors } = theme;
  const muted = { color: colors.foregroundMuted, fontSize: TYPE.meta };
  const danger = { color: colors.statusDanger, fontSize: TYPE.meta };
  const settings: Settings | null = loaded
    ? {
        values: loaded.sessions,
        saving,
        save: (sessions) => {
          setLastSave("sessions");
          host.save({ sessions });
        },
      }
    : null;
  const loading = host.query.isPending ? <Text style={muted}>Loading…</Text> : null;
  return (
    <Compact.Provider value={layout.compact}>
      <ScrollView contentContainerStyle={{ padding: SPACE.lg, gap: SPACE.xl }}>
        <SettingsSection title="Agent sessions">
          <Text style={muted}>Used by every session Multitrack starts, unless a step, hook or the start composer picks something else.</Text>
          {loading}
          {host.query.error ? <Text style={danger}>{host.query.error.message}</Text> : null}
          {providers.isPending || list?.providers.some((p) => p.status === "loading") ? <Text style={muted}>Checking providers…</Text> : null}
          {list?.error ? <Text style={danger}>Couldn't list Paseo's providers: {list.error}</Text> : null}
          {saveError && lastSave === "sessions" ? <Text style={danger}>{saveError}</Text> : null}
          {settings ? <ProviderTable theme={theme} settings={settings} list={list} compact={layout.compact} /> : null}
        </SettingsSection>
        <SettingsSection title="Merging">
          {loading}
          {loaded ? (
            <SettingsSwitch
              label="Delete the branch after merging"
              hint="Deletes the PR's branch on GitHub after Merge PR; the worktree's branch stays."
              error={lastSave === "merge" ? saveError : null}
              value={loaded.merge.deleteBranch}
              disabled={saving}
              onValueChange={(deleteBranch) => {
                setLastSave("merge");
                host.save({ merge: { deleteBranch } });
              }}
            />
          ) : null}
        </SettingsSection>
        <ProjectFilesSection theme={theme} />
      </ScrollView>
    </Compact.Provider>
  );
}

/**
 * The rows: every ready provider in Paseo's order, then each other provider that still has saved values or is the
 * saved default provider, unless Paseo is still discovering it.
 */
function rowsFor(list: ProviderList, values: SessionValues): string[] {
  const loading = new Set(list?.providers.filter((p) => p.status === "loading").map((p) => p.id));
  const saved = [values.defaultModels, values.defaultModes, values.defaultEfforts].flatMap((r) => Object.keys(r));
  if (values.defaultProvider) saved.push(values.defaultProvider);
  return [...new Set([...readyProviders(list).map((p) => p.id), ...saved.filter((p) => !loading.has(p))])];
}

function ProviderTable({ theme, settings, list, compact }: { theme: PluginTheme; settings: Settings; list: ProviderList; compact: boolean }) {
  const { width, ref, onLayout } = useWidth(null);
  // 0 is "not measured yet", which counts as wide.
  const stacked = compact || (width > 0 && width < TABLE_MIN_WIDTH);
  const head = { flex: 1, color: theme.colors.foregroundMuted, fontSize: TYPE.small, fontWeight: WEIGHT.medium };
  return (
    <View ref={ref} onLayout={onLayout} style={{ gap: stacked ? SPACE.lg : SPACE.sm }}>
      {stacked ? null : (
        <View style={{ flexDirection: "row", gap: SPACE.sm, borderBottomWidth: 1, borderBottomColor: theme.colors.border, paddingBottom: SPACE.xs }}>
          <Text style={head}>Provider</Text>
          {FIELDS.map((f) => (
            <Text key={f.field} style={head}>
              {f.title}
            </Text>
          ))}
        </View>
      )}
      {rowsFor(list, settings.values).map((p) =>
        // A list that can't be read can't say which providers Paseo offers, so every row keeps its selects.
        !list || list.error || isAvailable(list, p) ? (
          <AvailableProviderRow key={p} theme={theme} provider={p} settings={settings} list={list} stacked={stacked} />
        ) : (
          <UnavailableProviderRow key={p} theme={theme} provider={p} settings={settings} stacked={stacked} />
        ),
      )}
    </View>
  );
}

/** The provider's name, with the "default" pill on the default provider's row and "make default" on the others. */
function ProviderName({ theme, label, provider, settings, canMakeDefault }: { theme: PluginTheme; label: string; provider: string; settings: Settings; canMakeDefault: boolean }) {
  const isDefault = settings.values.defaultProvider === provider;
  return (
    <View style={{ flex: 1, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE.sm, minHeight: 32 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium }}>{label}</Text>
      {/* Decision 75: the default can be moved to another provider but never cleared, so its own row has no action. */}
      {isDefault ? <Tag theme={theme} tone="success" label="default" /> : null}
      {!isDefault && canMakeDefault ? (
        <LinkButton
          theme={theme}
          label="make default"
          hint={`Make ${label} the default provider`}
          onPress={() => !settings.saving && settings.save({ ...settings.values, defaultProvider: provider })}
        />
      ) : null}
    </View>
  );
}

function Row({ theme, name, cells, notes, stacked }: { theme: PluginTheme; name: ReactNode; cells?: { title: string; cell: ReactNode }[]; notes: Note[]; stacked: boolean }) {
  return (
    <View style={{ gap: SPACE.xs }}>
      {stacked ? (
        <View style={{ gap: SPACE.sm }}>
          {name}
          {cells?.map((c) => (
            <View key={c.title} style={{ gap: SPACE.xs }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.small }}>{c.title}</Text>
              {c.cell}
            </View>
          ))}
        </View>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
          {name}
          {cells?.map((c) => (
            <View key={c.title} style={{ flex: 1, minWidth: 0 }}>
              {c.cell}
            </View>
          ))}
        </View>
      )}
      {notes.map((n) => (
        <View key={n.text} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE.sm }}>
          <Text style={{ color: theme.colors.statusWarning, fontSize: TYPE.meta, flexShrink: 1 }}>{n.text}</Text>
          {n.clear ? <LinkButton theme={theme} label="Clear" hint={n.clearHint} onPress={n.clear} /> : null}
        </View>
      ))}
    </View>
  );
}

/**
 * A provider Paseo offers: a select each for its default model, mode and effort, showing what applies now. A saved
 * value that's no longer offered is skipped when starting sessions, so it gets an amber line and a Clear instead.
 */
function AvailableProviderRow({ theme, provider, settings, list, stacked }: { theme: PluginTheme; provider: string; settings: Settings; list: ProviderList; stacked: boolean }) {
  const models = useSessionModels({ provider });
  const modes = useSessionModes({ provider });
  const label = providerLabel(list, provider);
  const { defaultModels, defaultModes, defaultEfforts } = settings.values;
  const listed = models.data?.models ?? [];
  const savedModel = defaultModels[provider];
  const model = savedModel && listed.some((m) => m.id === savedModel) ? savedModel : undefined;
  // The effort follows the model the provider's sessions start on.
  const effective = listed.find((m) => m.id === (model ?? models.data?.defaultModelId));
  const savedEffort = defaultEfforts[provider];
  const effort = savedEffort && effective?.thinking.some((t) => t.id === savedEffort) ? savedEffort : undefined;
  const offeredModes = modes.data?.modes ?? [];
  const savedMode = defaultModes[provider];
  const mode = savedMode && offeredModes.some((m) => m.id === savedMode) ? savedMode : undefined;
  const set = (field: Field) => (next: string | undefined) => settings.save(setSessionDefault(settings.values, provider, field, next ?? ""));
  const stale = (field: Field, text: string): Note => ({
    text,
    clear: () => !settings.saving && settings.save(clearSessionDefault(settings.values, provider, field)),
    clearHint: `Clear ${label}'s saved ${field}`,
  });
  const notes: Note[] = [];
  if (models.data?.error) notes.push({ text: `Couldn't list models: ${models.data.error}` });
  else if (savedModel && !model && models.data) notes.push(stale("model", `Saved model "${savedModel}" is no longer offered; the provider default applies.`));
  if (savedEffort && !effort && effective) notes.push(stale("effort", `Saved effort "${savedEffort}" isn't offered by ${effective.label}; the model's default applies.`));
  if (modes.data?.error) notes.push({ text: `Couldn't list modes: ${modes.data.error}` });
  // Derived from the saved values rather than the cached staleDefaultModeId, which outlives a newly picked mode.
  else if (savedMode && !mode && modes.data) notes.push(stale("mode", `Saved mode "${savedMode}" is no longer offered; the provider default applies.`));
  if (savedMode === undefined) notes.push({ text: UNATTENDED_HINT });
  const select = (field: Field, options: DropdownOption[], value: string | undefined, disabled: boolean) => (
    <Dropdown theme={theme} label={`${label} ${field}`} options={options} value={value} onChange={set(field)} disabled={settings.saving || disabled} fullWidth />
  );
  const cells = [
    { title: "Model", cell: select("model", [{ id: undefined, label: "Provider default" }, ...listed.map((m) => ({ id: m.id, label: m.label }))], model, models.isPending) },
    { title: "Mode", cell: select("mode", [{ id: undefined, label: defaultModeLabel(list, provider) }, ...offeredModes.map((m) => ({ id: m.id, label: m.label }))], mode, modes.isPending) },
    {
      title: "Effort",
      cell: select("effort", [{ id: undefined, label: "Model default" }, ...(effective?.thinking ?? []).map((t) => ({ id: t.id, label: t.label }))], effort, models.isPending || !effective?.thinking.length),
    },
  ];
  return <Row theme={theme} name={<ProviderName theme={theme} label={label} provider={provider} settings={settings} canMakeDefault />} cells={cells} notes={notes} stacked={stacked} />;
}

/** A provider Paseo no longer offers that's still saved: no selects and no lists to fetch, only what's left to clear. */
function UnavailableProviderRow({ theme, provider, settings, stacked }: { theme: PluginTheme; provider: string; settings: Settings; stacked: boolean }) {
  const { defaultProvider, defaultModels, defaultModes, defaultEfforts } = settings.values;
  const notes: Note[] = [];
  if (defaultProvider === provider) notes.push({ text: `Paseo doesn't offer ${provider}, so sessions start on the first available provider. Make another provider the default.` });
  if ([defaultModels, defaultModes, defaultEfforts].some((r) => provider in r)) {
    notes.push({
      text: `Paseo no longer offers ${provider}; its saved values are ignored.`,
      clear: () => !settings.saving && settings.save(clearSessionDefault(settings.values, provider)),
      clearHint: `Clear ${provider}'s saved values`,
    });
  }
  return <Row theme={theme} name={<ProviderName theme={theme} label={provider} provider={provider} settings={settings} canMakeDefault={false} />} notes={notes} stacked={stacked} />;
}
