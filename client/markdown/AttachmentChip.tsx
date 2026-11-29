import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Text } from "react-native";
import { fileKind } from "../../shared/file-kind.ts";
import type { DocFiles } from "./Markdown.tsx";
import { TYPE } from "../ui.tsx";

/**
 * An inline reference to a file: its type and name. Pressing it opens the file where that's
 * possible. A reference to a file that's gone shows muted as "missing: name". It's Text, so it
 * flows inside a paragraph.
 */
export function AttachmentChip({ name, files, theme }: { name: string; files?: DocFiles; theme: PluginTheme }) {
  const { colors } = theme;
  const file = files?.list.find((f) => f.name === name);
  const missing = !!files && !file;
  const kind = fileKind(name, file?.mime);
  const open = file && files?.onOpen ? () => files.onOpen!(name) : undefined;
  return (
    <Text
      accessibilityRole={open ? "button" : undefined}
      accessibilityLabel={missing ? `Missing attachment ${name}` : open ? `Open ${name}` : name}
      onPress={open}
      style={{
        color: missing ? colors.foregroundMuted : open ? colors.accent : colors.foreground,
        backgroundColor: colors.surface2,
        fontSize: TYPE.row,
        fontStyle: missing ? "italic" : "normal",
        textDecorationLine: missing ? "line-through" : "none",
      }}
    >
      {" "}
      <Icon name={missing ? "TriangleAlert" : kind.icon} size={12} color={missing ? colors.foregroundMuted : open ? colors.accent : colors.foreground} />
      {` ${missing ? `missing: ${name}` : name} `}
    </Text>
  );
}
