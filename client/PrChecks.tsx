import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { type ReactNode, useContext, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { prCheckCounts, type PrCheck, type PrCheckState } from "../shared/pull-request.ts";
import { Compact, SPACE, StatusMark, type StatusTone, TOUCH_TARGET, TYPE, WEIGHT } from "./ui.tsx";

const STATE_TONE: Record<PrCheckState, StatusTone> = { failed: "failed", pending: "working", skipped: "idle", passed: "done" };

/**
 * The PR line's checks (decision 27): a chip of marks and counts for the line, and the rows that go under it. The rows
 * are folded by default, except failed ones: a failure must never be behind a fold, and they sort first, so unfolding
 * only adds rows below them.
 */
export function usePrChecks(theme: PluginTheme, checks: readonly PrCheck[]): { chip: ReactNode; rows: ReactNode } {
  const { colors } = theme;
  const compact = useContext(Compact);
  const [folded, setFolded] = useState(true);
  if (checks.length === 0) return { chip: null, rows: null };
  const counts = prCheckCounts(checks);
  const label = `Checks: ${counts.map(({ state, count }) => `${count} ${state}`).join(", ")}`;
  const canUnfold = checks.some((check) => check.state !== "failed");
  const shown = folded ? checks.filter((check) => check.state === "failed") : checks;
  // Whenever rows show, the chip and its rows read as one tab: square bottom corners and a neck down to the rows.
  const joined = shown.length > 0;
  const chipStyle = { flexDirection: "row", alignItems: "center", gap: SPACE.sm, minHeight: compact ? TOUCH_TARGET : 28, paddingHorizontal: SPACE.sm, borderRadius: 6, borderBottomLeftRadius: joined ? 0 : 6, borderBottomRightRadius: joined ? 0 : 6, backgroundColor: colors.surface1 } as const;
  const marks = (
    <>
      {joined ? (
        <>
          <View testID="pr-checks-neck" style={{ position: "absolute", top: "100%", left: 0, right: 0, height: SPACE.xs, backgroundColor: colors.surface1 }} />
          {/* The rounded inner corner: the fill as a curved border round a transparent hole, so the page shows through whatever its colour. */}
          <View testID="pr-checks-corner" style={{ position: "absolute", top: "100%", left: -SPACE.xs, width: SPACE.xs, height: SPACE.xs, overflow: "hidden" }}>
            <View style={{ width: 2 * SPACE.xs, height: 2 * SPACE.xs, borderRightWidth: SPACE.xs, borderBottomWidth: SPACE.xs, borderBottomRightRadius: 2 * SPACE.xs, borderColor: colors.surface1 }} />
          </View>
        </>
      ) : null}
      {counts.map(({ state, count }) => (
        <View key={state} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
          <StatusMark theme={theme} tone={STATE_TONE[state]} size={12} />
          <Text style={state === "failed" ? { color: colors.statusDanger, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold } : { color: colors.foregroundMuted, fontSize: TYPE.meta }}>{count}</Text>
        </View>
      ))}
      {canUnfold ? <Icon name={folded ? "ChevronDown" : "ChevronUp"} size={12} color={colors.foregroundMuted} /> : null}
    </>
  );
  const chip = canUnfold ? (
    <Pressable accessibilityRole="button" accessibilityLabel={label} aria-expanded={!folded} onPress={() => setFolded(!folded)} style={chipStyle}>
      {marks}
    </Pressable>
  ) : (
    <View accessible accessibilityRole="text" accessibilityLabel={label} style={chipStyle}>
      {marks}
    </View>
  );
  return { chip, rows: joined ? <PrCheckRows theme={theme} checks={shown} /> : null };
}

/** PR checks, each a link out to GitHub. */
function PrCheckRows({ theme, checks }: { theme: PluginTheme; checks: readonly PrCheck[] }) {
  const { colors } = theme;
  const compact = useContext(Compact);
  // Square under the chip, which joins it from above.
  return (
    <View style={{ backgroundColor: colors.surface1, borderRadius: 6, borderTopRightRadius: 0, paddingHorizontal: SPACE.sm }}>
      {checks.map((check) => {
        const color = check.state === "failed" ? colors.statusDanger : undefined;
        return (
          <Pressable
            key={check.name}
            accessibilityRole="link"
            accessibilityLabel={`${check.name}: ${check.state}, open on GitHub`}
            onPress={() => void openExternalUrl(check.url).catch(() => undefined)}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.sm, minHeight: compact ? TOUCH_TARGET : 36, opacity: pressed ? 0.6 : 1 })}
          >
            <StatusMark theme={theme} tone={STATE_TONE[check.state]} />
            <Text style={{ flex: 1, color: color ?? colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium }} numberOfLines={1}>
              {check.name}
            </Text>
            <Text style={{ color: color ?? colors.foregroundMuted, fontSize: TYPE.meta }}>{check.state}</Text>
            <Icon name="ArrowUpRight" size={12} color={colors.foregroundMuted} />
          </Pressable>
        );
      })}
    </View>
  );
}
