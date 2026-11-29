import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Image, Pressable, Text, View } from "react-native";
import { READ_CHUNK_BYTES } from "../../shared/attachment-refs.ts";
import { fileKind } from "../../shared/file-kind.ts";
import { attachmentReadRpc, type AttachmentOwner, type AttachmentView } from "../../shared/rpc.ts";
import { queryKeys } from "../hooks.ts";
import { TYPE } from "../ui.tsx";

/**
 * Bytes are fetched in chunks over plugin RPC and shown as a data URI. Kept out of the
 * "multitrack" query prefix so refreshes after every mutation don't refetch them; the key
 * changes when the file does (name, size, time).
 */
export function useAttachmentDataUri(owner: AttachmentOwner, file: AttachmentView) {
  const read = useRpc(attachmentReadRpc);
  return useQuery({
    queryKey: queryKeys.attachmentData(owner, file),
    queryFn: async () => {
      let data = "";
      for (let offset = 0; offset < file.size; offset += READ_CHUNK_BYTES) {
        data += (await read({ owner, name: file.name, offset, length: Math.min(READ_CHUNK_BYTES, file.size - offset) })).data;
      }
      return `data:${fileKind(file.name, file.mime).mime};base64,${data}`;
    },
    staleTime: Infinity,
    gcTime: 5 * 60 * 1000,
  });
}

/** An image attachment shown inline, as wide as it is (up to the container). */
export function AttachmentImage({
  owner,
  file,
  alt,
  theme,
  onOpen,
}: {
  owner: AttachmentOwner;
  file: AttachmentView;
  alt: string;
  theme: PluginTheme;
  onOpen?: (name: string) => void;
}) {
  const { colors } = theme;
  const uri = useAttachmentDataUri(owner, file);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!uri.data) return;
    let live = true;
    Image.getSize(
      uri.data,
      (w, h) => live && setNatural({ width: w, height: h }),
      () => live && setNatural({ width: 320, height: 200 }),
    );
    return () => {
      live = false;
    };
  }, [uri.data]);

  const shown = natural && width > 0 ? Math.min(natural.width, width) : 0;
  const label = alt || file.name;
  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ alignSelf: "stretch" }}>
      {uri.isError ? (
        <Text style={{ color: colors.statusDanger, fontSize: TYPE.meta }}>Couldn't load {file.name}</Text>
      ) : !uri.data || !natural || shown === 0 ? (
        <View style={{ height: 80, borderRadius: 6, backgroundColor: colors.surface1, justifyContent: "center", alignItems: "center" }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>Loading {file.name}…</Text>
        </View>
      ) : (
        <Pressable
          accessibilityRole={onOpen ? "button" : "image"}
          accessibilityLabel={onOpen ? `Open ${label}` : label}
          disabled={!onOpen}
          onPress={onOpen ? () => onOpen(file.name) : undefined}
          style={{ alignSelf: "flex-start" }}
        >
          <Image
            source={{ uri: uri.data }}
            accessibilityLabel={label}
            resizeMode="contain"
            style={{ width: shown, height: (shown * natural.height) / natural.width, borderRadius: 6, borderWidth: 1, borderColor: colors.border }}
          />
        </Pressable>
      )}
    </View>
  );
}
