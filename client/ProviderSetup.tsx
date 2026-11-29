import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import type { ProviderInfo } from "../shared/rpc.ts";
import { setSessionDefault } from "../shared/settings.ts";
import { useHostSettings, useProviders, useSessionModes } from "./hooks.ts";
import { defaultModeLabel, UNATTENDED_HINT } from "./providers.ts";
import { Button, Chip, ErrorText, Section, SPACE, TYPE, WEIGHT } from "./ui.tsx";

/** Why a provider can't be picked yet, or at all, in Paseo's words where it gives them. */
function stateText(p: ProviderInfo): string | null {
  if (p.status === "ready") return null;
  if (p.status === "loading") return "Checking that it works…";
  if (p.status === "disabled") return "Turned off in Paseo";
  return p.error ?? (p.status === "error" ? "Paseo reports an error" : "Not available on this machine");
}

/**
 * Provider setup (decision 75): in place of the board while no default provider is saved. Every
 * provider Paseo knows is listed as discovery settles each one, so a ready one can be picked without
 * waiting for the rest. Saving makes the board appear.
 */
export function ProviderSetup({ theme, onSkip }: { theme: PluginTheme; onSkip: () => void }) {
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.meta };
  const host = useHostSettings();
  const providers = useProviders({ poll: true });
  const list = providers.data;
  const [choice, setPicked] = useState<string | undefined>(undefined);
  const [mode, setMode] = useState<string | undefined>(undefined);
  const ready = list?.providers.filter((p) => p.status === "ready") ?? [];
  // With one ready provider there's nothing to choose, so it's the pick until another is clicked. It's kept
  // in state so a provider that becomes ready later, while the list is polled, doesn't unpick it.
  if (choice === undefined && ready.length === 1) setPicked(ready[0]!.id);
  const picked = choice ?? (ready.length === 1 ? ready[0]!.id : undefined);
  const noneReady = !!list && !list.error && ready.length === 0 && !list.providers.some((p) => p.status === "loading");
  const modes = useSessionModes({ provider: picked, enabled: !!picked });
  const values = host.query.data?.sessions;
  // A mode already in the settings file shows as the pick, so saving doesn't silently keep a different one.
  // Until the modes load, the file's entry stands in, so a quick Save doesn't clear it.
  const shown = mode ?? (modes.data ? (modes.data.defaultModeId ?? undefined) : picked ? values?.defaultModes[picked] : undefined);
  const listError = providers.error?.message ?? list?.error;
  const save = () => {
    if (!picked || !values) return;
    // "" (Provider default) clears a mode the file already had, which the screen showed as the pick.
    host.save({ sessions: setSessionDefault({ ...values, defaultProvider: picked }, picked, "mode", shown ?? "") });
  };
  return (
    <ScrollView contentContainerStyle={{ padding: SPACE.xxl, gap: SPACE.lg, width: "100%", maxWidth: 720, alignSelf: "center" }}>
      <Text style={{ color: theme.colors.foreground, fontSize: TYPE.title, fontWeight: WEIGHT.semibold }}>Set up a provider</Text>
      <Text style={{ color: theme.colors.foreground }}>
        Pick the provider Multitrack starts agents on, and the permission mode they start in. You can change both, and each provider's model and effort, in
        Multitrack's settings.
      </Text>
      <Section theme={theme} title="Provider">
        {providers.isPending ? <Text style={muted}>Loading Paseo's providers…</Text> : null}
        {listError ? (
          <View style={{ gap: SPACE.sm, alignItems: "flex-start" }}>
            <ErrorText theme={theme} error={`Couldn't list Paseo's providers: ${listError}`} />
            <Button theme={theme} label="Retry" onPress={() => void providers.refetch()} />
          </View>
        ) : null}
        <View accessibilityRole="radiogroup" style={{ gap: SPACE.sm }}>
          {list?.providers.map((p) => (
            <View key={p.id} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.md, flexWrap: "wrap" }}>
              <Chip theme={theme} radio label={p.label} selected={p.id === picked} disabled={p.status !== "ready"} onPress={() => (setPicked(p.id), setMode(undefined))} />
              {stateText(p) ? <Text style={muted}>{stateText(p)}</Text> : null}
            </View>
          ))}
        </View>
        {noneReady ? (
          <View style={{ gap: SPACE.sm, alignItems: "flex-start" }}>
            <Text style={muted}>No provider is ready. Install one or turn it on in Paseo's settings, then refresh.</Text>
            <Button theme={theme} label="Refresh" onPress={() => void providers.refetch()} />
          </View>
        ) : null}
      </Section>
      {picked ? (
        <Section theme={theme} title="Permission mode">
          <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
            {[{ id: undefined, label: defaultModeLabel(list, picked) }, ...(modes.data?.modes ?? [])].map((m) => (
              <Chip key={m.id ?? ""} theme={theme} radio label={m.label} selected={(m.id ?? "") === (shown ?? "")} onPress={() => setMode(m.id ?? "")} />
            ))}
          </View>
          {modes.data?.error ? <Text style={muted}>Couldn't list modes: {modes.data.error}</Text> : null}
          {shown ? null : <Text style={muted}>{UNATTENDED_HINT}</Text>}
        </Section>
      ) : null}
      <View style={{ alignItems: "flex-start", gap: SPACE.sm }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.sm }}>
          <Button theme={theme} kind="primary" label="Save and open the board" disabled={!picked || !values} pending={host.saving ? "Saving…" : undefined} onPress={save} />
          {/* Without a saved provider the server starts agents on the first available one and notes it on the task. */}
          <Button theme={theme} label="Skip for now" onPress={onSkip} />
        </View>
        <ErrorText theme={theme} error={host.saveError} />
      </View>
    </ScrollView>
  );
}
