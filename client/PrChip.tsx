import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { useContext } from "react";
import { Pressable, Text } from "react-native";
import { prLabel, type PullRequest } from "../shared/pull-request.ts";
import { Compact, SPACE, TYPE, WEIGHT } from "./ui.tsx";

/** GitHub's merged-PR purple. The host theme has no purple, and this one reads on light and dark surfaces. */
export const MERGED_PURPLE = "#8957e5";

/** "PR #42 · draft". Opens the PR in the browser; a merged PR is purple and a closed one is muted. */
export function PrChip({ pr, theme }: { pr: PullRequest; theme: PluginTheme }) {
  const { colors } = theme;
  const muted = pr.state === "closed";
  const color = pr.state === "merged" ? MERGED_PURPLE : colors.accent;
  const compact = useContext(Compact);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={`${prLabel(pr)}, open on GitHub`}
      hitSlop={compact ? { top: 12, bottom: 12, left: 4, right: 4 } : undefined}
      onPress={(e) => {
        // Inside a card, the tap is the chip's only: the card mustn't open the task as well.
        e?.stopPropagation?.();
        void openExternalUrl(pr.url).catch(() => undefined);
      }}
      style={({ pressed }) => ({
        opacity: pressed ? 0.6 : muted ? 0.6 : 1,
        borderColor: muted ? colors.border : color,
        borderWidth: 1,
        borderRadius: 999,
        paddingHorizontal: SPACE.sm,
        paddingVertical: 1,
      })}
    >
      <Text style={{ color: muted ? colors.foregroundMuted : color, fontSize: TYPE.small, fontWeight: WEIGHT.medium }} numberOfLines={1}>
        {prLabel(pr)}
      </Text>
    </Pressable>
  );
}
