import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Pressable, Text, View } from "react-native";
import { READ_CHUNK_BYTES } from "../../shared/attachment-refs.ts";
import { fileKind, formatSize } from "../../shared/file-kind.ts";
import { attachmentReadRpc, type AttachmentOwner, type AttachmentView } from "../../shared/rpc.ts";
import { queryKeys } from "../hooks.ts";
import { blobUrl, revokeBlobUrl, videoElement } from "../web.ts";
import { SPACE, TYPE, WEIGHT } from "../ui.tsx";

/**
 * A video attachment (a QA recording) as a card: name, size and Play. Nothing is read until you press
 * Play, so a task with many rounds attached stays cheap to open and refresh. Then the bytes come in
 * chunks like an image's, cached the same way (outside the refresh prefix), and play from an object
 * URL that this card releases when it goes. Web only: see `DocFiles.playVideo`.
 */
export function AttachmentVideo({ owner, file, theme }: { owner: AttachmentOwner; file: AttachmentView; theme: PluginTheme }) {
  const { colors } = theme;
  const read = useRpc(attachmentReadRpc);
  const queryKey = [...queryKeys.attachmentData(owner, file), "chunks"];
  // Bytes already read (an earlier card for the same file) play without pressing Play again.
  const client = useQueryClient();
  const [cached] = useState(() => client.getQueryData(queryKey) !== undefined);
  const [playing, setPlaying] = useState(cached);
  const [loaded, setLoaded] = useState(0);
  const total = Math.max(1, Math.ceil(file.size / READ_CHUNK_BYTES));
  const bytes = useQuery({
    queryKey,
    queryFn: async () => {
      const chunks: string[] = [];
      for (let offset = 0; offset < file.size; offset += READ_CHUNK_BYTES) {
        chunks.push((await read({ owner, name: file.name, offset, length: Math.min(READ_CHUNK_BYTES, file.size - offset) })).data);
        setLoaded(chunks.length);
      }
      return chunks;
    },
    enabled: playing,
    staleTime: Infinity,
    gcTime: 5 * 60 * 1000,
  });
  const mime = fileKind(file.name, file.mime).mime;
  // False once the bytes are in but no object URL could be made, so the card errors instead of loading forever.
  const [url, setUrl] = useState<string | false | null>(null);
  useEffect(() => {
    if (!bytes.data) return;
    const made = blobUrl(bytes.data, mime);
    setUrl(made ?? false);
    return () => {
      if (made) revokeBlobUrl(made);
    };
  }, [bytes.data, mime]);

  return (
    <View style={{ alignSelf: "stretch", gap: SPACE.sm, borderWidth: 1, borderColor: colors.border, borderRadius: 6, padding: SPACE.sm, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
        <Icon name="Film" size={14} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foreground, fontSize: TYPE.row, flex: 1 }} numberOfLines={1}>
          {file.name}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{formatSize(file.size)}</Text>
        {playing ? null : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Play ${file.name}`}
            onPress={() => setPlaying(true)}
            style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs, paddingHorizontal: SPACE.md, paddingVertical: SPACE.xs, borderRadius: 4, backgroundColor: colors.accent }}
          >
            <Icon name="Play" size={12} color={colors.accentForeground} />
            <Text style={{ color: colors.accentForeground, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>Play</Text>
          </Pressable>
        )}
      </View>
      {bytes.isError || url === false ? (
        <Text style={{ color: colors.statusDanger, fontSize: TYPE.meta }}>Couldn't load {file.name}</Text>
      ) : playing && !url ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>
          Loading {Math.min(loaded, total)}/{total}…
        </Text>
      ) : url ? (
        videoElement({ src: url, label: file.name, autoPlay: !cached })
      ) : null}
    </View>
  );
}
