import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { tracksRenderRpc } from "../../shared/rpc.ts";
import { withoutRowIds, type TrackDraft } from "../../shared/track-draft.ts";
import { queryKeys, useDebouncedValue } from "../hooks.ts";
import { MONO } from "../markdown/Markdown.tsx";
import { ErrorText, SPACE, TYPE } from "../ui.tsx";

/** Rendering goes to the server, so it waits for a pause in typing. */
const RENDER_DEBOUNCE_MS = 300;

/**
 * Exactly what Save will write, comments included (decision 41). Read-only: the file is still
 * yours to edit by hand. YAML is made on the server, which has the `yaml` library (decision 26).
 */
export function YamlTab({ theme, draft, file, dir, copyOf }: { theme: PluginTheme; draft: TrackDraft; file: string | null; dir: string; copyOf?: string }) {
  const { colors } = theme;
  const render = useRpc(tracksRenderRpc);
  const settled = useDebouncedValue(draft, RENDER_DEBOUNCE_MS);
  const query = useQuery({
    queryKey: queryKeys.trackRender(settled, copyOf),
    queryFn: () => render({ draft: withoutRowIds(settled), copyOf }),
    placeholderData: keepPreviousData,
  });
  return (
    <View style={{ gap: SPACE.sm }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>
        What Save writes to {dir}/{file ?? `${draft.id}.yaml`}. Edit the file by hand to change it here.
      </Text>
      <ErrorText theme={theme} error={query.error} />
      <Text
        selectable
        accessibilityLabel="Track YAML"
        style={{ color: colors.foreground, fontFamily: MONO, fontSize: TYPE.meta, lineHeight: 18, padding: SPACE.md, borderRadius: 6, backgroundColor: colors.surface1 }}
      >
        {query.data?.yaml ?? "…"}
      </Text>
    </View>
  );
}
