import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { lineDiff } from "../../shared/line-diff.ts";
import { taskRestoreRpc, taskVersionsRpc, type TaskView, type VersionKind, type VersionView } from "../../shared/rpc.ts";
import { timeAgo } from "../../shared/time.ts";
import { queryKeys, useRefreshAll } from "../hooks.ts";
import { Markdown, MONO, type DocFiles } from "../markdown/Markdown.tsx";
import { Button, ConfirmStrip, ErrorText, LinkButton, type PressState, SPACE, Tab, tint, TYPE, WEIGHT } from "../ui.tsx";

const KIND_BADGE: Partial<Record<VersionKind, string>> = {
  created: "created",
  restore: "restored",
  kept_mine: "kept yours",
  checkbox: "checkbox",
  attachment_rename: "file renamed",
};

export function authorLabel(author: string): string {
  return author === "you" ? "You" : author;
}

/**
 * Every version of the title and definition, newest first. Pick one to read it rendered or as a
 * line diff against the current version; Restore saves it as a new version.
 */
export function History({
  task,
  theme,
  files,
  initialVersionId,
  onClose,
}: {
  task: TaskView;
  theme: PluginTheme;
  files: DocFiles;
  /** Opened from the conflict banner: show this version first. */
  initialVersionId?: number;
  onClose: () => void;
}) {
  const { colors } = theme;
  const list = useRpc(taskVersionsRpc);
  const restore = useRpc(taskRestoreRpc);
  const refresh = useRefreshAll();
  const versions = useQuery({ queryKey: queryKeys.versions(task.id, task.versionId), queryFn: () => list({ id: task.id }) });
  const [selected, setSelected] = useState<number | null>(initialVersionId ?? null);
  const [diff, setDiff] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const restoring = useMutation({
    mutationFn: (versionId: number) => restore({ id: task.id, versionId }),
    onSuccess: ({ task: after }) => {
      setConfirming(false);
      setSelected(after.versionId);
      void refresh();
    },
  });

  const all = versions.data?.versions ?? [];
  const current = all.find((v) => v.id === task.versionId) ?? all[0];
  const picked = all.find((v) => v.id === selected) ?? null;

  return (
    <View style={{ gap: SPACE.md, padding: SPACE.md, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Text style={{ color: colors.foreground, fontWeight: WEIGHT.semibold, flex: 1 }}>History</Text>
        <LinkButton theme={theme} label="Close" onPress={onClose} />
      </View>
      {versions.isPending ? <Text style={{ color: colors.foregroundMuted }}>Loading…</Text> : null}
      <ErrorText theme={theme} error={versions.error} />
      <ScrollView style={{ maxHeight: 220 }} nestedScrollEnabled>
        {all.map((v, i) => (
          <VersionRow
            key={v.id}
            version={v}
            number={all.length - i}
            theme={theme}
            current={v.id === task.versionId}
            selected={v.id === selected}
            onPress={() => setSelected(v.id === selected ? null : v.id)}
          />
        ))}
      </ScrollView>
      {picked && current ? (
        <View style={{ gap: SPACE.sm, borderTopWidth: 1, borderTopColor: colors.border, paddingTop: SPACE.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, flexWrap: "wrap" }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, flex: 1 }}>
              {authorLabel(picked.author)} · {new Date(picked.at).toLocaleString()}
            </Text>
            <View role="tablist" style={{ flexDirection: "row", gap: SPACE.xs }}>
              <Tab theme={theme} label="Rendered" selected={!diff} onPress={() => setDiff(false)} />
              <Tab theme={theme} label="Diff vs current" selected={diff} onPress={() => setDiff(true)} />
            </View>
            {picked.id !== task.versionId && !confirming ? <Button theme={theme} kind="destructive" label="Restore…" onPress={() => setConfirming(true)} /> : null}
          </View>
          {confirming && picked.id !== task.versionId ? (
            <ConfirmStrip
              theme={theme}
              icon="History"
              question="Restore this version?"
              consequence="It's saved as a new version; the current one stays in History."
              verb="Restore"
              tone="destroy"
              busy={restoring.isPending && "Restoring…"}
              error={restoring.error}
              onConfirm={() => restoring.mutate(picked.id)}
              onCancel={() => setConfirming(false)}
            />
          ) : null}
          {picked.title !== current.title ? (
            <Text style={{ color: colors.foreground, fontSize: TYPE.row }}>
              Title: <Text style={{ fontWeight: WEIGHT.semibold }}>{picked.title}</Text>
              {diff ? <Text style={{ color: colors.foregroundMuted }}>{` (now “${current.title}”)`}</Text> : null}
            </Text>
          ) : null}
          {diff ? (
            <Diff theme={theme} before={current.description} after={picked.description} />
          ) : picked.description.trim() ? (
            <Markdown source={picked.description} theme={theme} files={files} />
          ) : (
            <Text style={{ color: colors.foregroundMuted }}>(empty)</Text>
          )}
          <ErrorText theme={theme} error={restoring.error} />
        </View>
      ) : null}
    </View>
  );
}

function VersionRow({
  version,
  number,
  theme,
  current,
  selected,
  onPress,
}: {
  version: VersionView;
  number: number;
  theme: PluginTheme;
  current: boolean;
  selected: boolean;
  onPress: () => void;
}) {
  const { colors } = theme;
  const badge = KIND_BADGE[version.kind];
  return (
    <Pressable
      accessibilityRole="button"
      aria-current={selected}
      onPress={onPress}
      style={({ hovered }: PressState) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: SPACE.sm,
        paddingVertical: SPACE.sm,
        paddingHorizontal: SPACE.sm,
        borderRadius: 6,
        backgroundColor: selected ? colors.surface2 : hovered ? colors.surface0 : "transparent",
      })}
    >
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, width: 34 }}>v{number}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, width: 70 }}>{timeAgo(version.at)}</Text>
      <Text style={{ color: colors.foreground, fontSize: TYPE.row, flex: 1 }} numberOfLines={1}>
        {authorLabel(version.author)}
      </Text>
      {badge ? <Badge theme={theme} label={badge} /> : null}
      {current ? <Badge theme={theme} label="current" accent /> : null}
    </Pressable>
  );
}

function Badge({ theme, label, accent }: { theme: PluginTheme; label: string; accent?: boolean }) {
  return (
    <Text
      style={{
        color: accent ? theme.colors.accentForeground : theme.colors.foregroundMuted,
        backgroundColor: accent ? theme.colors.accent : theme.colors.surface2,
        fontSize: TYPE.small,
        paddingHorizontal: SPACE.sm,
        paddingVertical: 1,
        borderRadius: 999,
        overflow: "hidden",
      }}
    >
      {label}
    </Text>
  );
}

/** The current version → this one, i.e. what restoring it would change. */
function Diff({ theme, before, after }: { theme: PluginTheme; before: string; after: string }) {
  const { colors } = theme;
  // History sits under the editor and the task refresh: diff only when a compared version changes.
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  if (lines.every((l) => l.kind === "same")) return <Text style={{ color: colors.foregroundMuted }}>Same as the current version.</Text>;
  return (
    <ScrollView horizontal>
      <View>
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, marginBottom: SPACE.xs }}>− only in the current version   + only in this one</Text>
        {lines.map((line, i) => (
          <Text
            key={i}
            style={{
              fontFamily: MONO,
              fontSize: TYPE.meta,
              lineHeight: 18,
              color: line.kind === "same" ? colors.foregroundMuted : colors.foreground,
              backgroundColor: line.kind === "add" ? tint(colors.statusSuccess) : line.kind === "del" ? tint(colors.statusDanger) : "transparent",
            }}
          >
            {`${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "} ${line.text}`}
          </Text>
        ))}
      </View>
    </ScrollView>
  );
}

