import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMutation } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { fileKind, formatSize } from "../../shared/file-kind.ts";
import { attachmentOpenRpc, attachmentRemoveRpc, attachmentRenameRpc, type AttachmentOwner, type AttachmentView } from "../../shared/rpc.ts";
import { useRefreshAll } from "../hooks.ts";
import type { Caps } from "../platform.ts";
import { useUpload, type UploadItem } from "../upload.ts";
import { pickFiles } from "../web.ts";
import { Button, ConfirmStrip, Compact, ErrorText, inputStyle, LinkButton, type PressState, SectionTitle, SPACE, TOUCH_TARGET, TYPE, WEIGHT } from "../ui.tsx";

/** Opens an attachment with the OS default app (on the daemon's machine). */
export function useOpenAttachment(owner: AttachmentOwner) {
  const open = useRpc(attachmentOpenRpc);
  return useMutation({ mutationFn: (name: string) => open({ owner, name }) });
}

/**
 * The files attached to a task (or a draft): type icon, name and size, no preview. A file opens
 * with the OS where that's possible; "⋯" renames or removes it. "Attach file…" uses the OS picker.
 */
export function AttachmentList({
  owner,
  files,
  theme,
  caps,
  onRenamed,
  uploads: lifted,
}: {
  owner: AttachmentOwner;
  files: readonly AttachmentView[];
  theme: PluginTheme;
  caps: Caps;
  /** A rename can add a suffix; drafts use this to update their own references. */
  onRenamed?: (from: string, to: string) => void;
  /**
   * Uploads started by the caller's own "Attach…" (the task detail's Attachments row). The list
   * then leaves out its title, its Attach file… and the empty-state sentence: the row has them.
   */
  uploads?: ReturnType<typeof useUpload>;
}) {
  const { colors } = theme;
  const own = useUpload(owner);
  const uploads = lifted ?? own;
  const open = useOpenAttachment(owner);
  const [menu, setMenu] = useState<string | null>(null);
  if (files.length === 0 && !caps.canPickFiles && uploads.items.length === 0) return null;
  return (
    <View style={{ gap: SPACE.sm }}>
      {lifted ? null : <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
        <View style={{ flex: 1 }}>
          <SectionTitle theme={theme} title="Attachments" count={files.length || undefined} />
        </View>
        {caps.canPickFiles ? (
          <LinkButton theme={theme} label="Attach file…" onPress={() => void pickFiles().then((picked) => picked.forEach((f) => void uploads.upload(f)))} />
        ) : null}
      </View>}
      {files.map((file) => (
        <AttachmentRow
          key={file.name}
          owner={owner}
          file={file}
          theme={theme}
          onOpen={caps.canOpenFiles ? () => open.mutate(file.name) : undefined}
          menuOpen={menu === file.name}
          onMenu={() => setMenu(menu === file.name ? null : file.name)}
          onRenamed={(to) => {
            setMenu(null);
            onRenamed?.(file.name, to);
          }}
        />
      ))}
      {files.length === 0 && uploads.items.length === 0 && !lifted ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>No files. Attach one, or paste or drop it into the editor.</Text>
      ) : null}
      <UploadProgress theme={theme} items={uploads.items} onDismiss={uploads.dismiss} />
      <ErrorText theme={theme} error={open.error} />
    </View>
  );
}

function AttachmentRow({
  owner,
  file,
  theme,
  onOpen,
  menuOpen,
  onMenu,
  onRenamed,
}: {
  owner: AttachmentOwner;
  file: AttachmentView;
  theme: PluginTheme;
  onOpen?: () => void;
  menuOpen: boolean;
  onMenu: () => void;
  onRenamed: (to: string) => void;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const kind = fileKind(file.name, file.mime);
  const rename = useRpc(attachmentRenameRpc);
  const remove = useRpc(attachmentRemoveRpc);
  const refresh = useRefreshAll();
  const [name, setName] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const renaming = useMutation({
    mutationFn: (to: string) => rename({ owner, from: file.name, to }),
    onSuccess: ({ name: to }) => {
      setName(null);
      refresh();
      onRenamed(to);
    },
  });
  const removing = useMutation({ mutationFn: () => remove({ owner, name: file.name }), onSuccess: () => void refresh() });

  return (
    <View style={{ gap: SPACE.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
        <Pressable
          accessibilityRole={onOpen ? "button" : undefined}
          accessibilityLabel={onOpen ? `Open ${file.name}` : file.name}
          disabled={!onOpen}
          onPress={onOpen}
          style={({ hovered }: PressState) => ({
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: SPACE.sm,
            minHeight: compact ? TOUCH_TARGET : 36,
            borderRadius: 6,
            backgroundColor: hovered && onOpen ? colors.surface1 : "transparent",
          })}
        >
          <FileIcon theme={theme} icon={kind.icon} />
          {/* A link is foreground text, never accent (decision 62). */}
          <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium, flexShrink: 1 }} numberOfLines={1}>
            {file.name}
          </Text>
          <View style={{ flex: 1 }} />
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{formatSize(file.size)}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={`More for ${file.name}`} onPress={onMenu} hitSlop={compact ? 14 : 6} style={{ paddingHorizontal: SPACE.sm }}>
          <Icon name="Ellipsis" size={16} color={colors.foregroundMuted} />
        </Pressable>
      </View>
      {menuOpen ? (
        <View style={{ gap: SPACE.sm, paddingLeft: SPACE.xxxl }}>
          {name !== null ? (
            <View style={{ flexDirection: "row", gap: SPACE.sm, alignItems: "center" }}>
              <TextInput
                accessibilityLabel="New name"
                value={name}
                onChangeText={setName}
                autoFocus
                onSubmitEditing={() => name.trim() && renaming.mutate(name.trim())}
                style={[inputStyle(theme), { flex: 1, paddingVertical: SPACE.sm }]}
              />
              <Button theme={theme} kind="primary" label={renaming.isPending ? "Renaming…" : "Rename"} disabled={!name.trim() || renaming.isPending} onPress={() => renaming.mutate(name.trim())} />
              <Button theme={theme} label="Cancel" onPress={() => setName(null)} />
            </View>
          ) : (
            <View style={{ flexDirection: "row", gap: SPACE.sm, flexWrap: "wrap" }}>
              <Button theme={theme} label="Rename" onPress={() => setName(file.name)} />
              {confirming ? null : <Button theme={theme} kind="destructive" label="Remove…" hint="Remove" onPress={() => setConfirming(true)} />}
            </View>
          )}
          {confirming ? (
            <ConfirmStrip
              theme={theme}
              icon="Trash2"
              question={`Remove ${file.name}?`}
              consequence="The file is deleted."
              verb="Remove"
              tone="destroy"
              busy={removing.isPending && "Removing…"}
              onConfirm={() => removing.mutate()}
              onCancel={() => setConfirming(false)}
            />
          ) : null}
          <ErrorText theme={theme} error={renaming.error ?? removing.error} />
        </View>
      ) : null}
    </View>
  );
}

/** Paseo's Lucide icon for the file type. Every name `fileKind` returns exists in Paseo 0.10.3's set. */
function FileIcon({ theme, icon }: { theme: PluginTheme; icon: string }) {
  return <Icon name={icon} size={16} color={theme.colors.foregroundMuted} />;
}

/** Uploads in flight (with progress) and failed ones (dismissable). */
export function UploadProgress({ theme, items, onDismiss }: { theme: PluginTheme; items: readonly UploadItem[]; onDismiss: (key: number) => void }) {
  const { colors } = theme;
  if (items.length === 0) return null;
  return (
    <View style={{ gap: SPACE.xs }}>
      {items.map((item) => (
        <View key={item.key} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
          <Text style={{ color: item.error ? colors.statusDanger : colors.foregroundMuted, fontSize: TYPE.meta, flex: 1 }} numberOfLines={2}>
            {item.error
              ? `${item.name}: ${item.error}`
              : `Uploading ${item.name}… ${item.size ? Math.round((item.sent / item.size) * 100) : 100}%`}
          </Text>
          {item.error ? <LinkButton theme={theme} label="Dismiss" onPress={() => onDismiss(item.key)} /> : null}
        </View>
      ))}
    </View>
  );
}
