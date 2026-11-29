import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useContext, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { HookRow } from "../shared/hook-rows.ts";
import { plainText } from "../shared/plain-text.ts";
import { saysNoQaSetting } from "../shared/qa.ts";
import { timeAgo } from "../shared/time.ts";
import { openTrackerSettings } from "./host.ts";
import { Markdown, type DocFiles } from "./markdown/Markdown.tsx";
import { Compact, LinkButton, SPACE, StatusMark, type StatusTone, TOUCH_TARGET, TYPE, WEIGHT } from "./ui.tsx";

const STATE_LABEL: Record<HookRow["state"], string> = {
  waiting: "waiting",
  running: "running",
  done: "done",
  needs_you: "needs you",
  held: "held",
  failed: "failed",
  skipped: "skipped",
  stopped: "stopped",
};
const STATE_TONE: Record<HookRow["state"], StatusTone> = {
  waiting: "idle",
  running: "working",
  done: "done",
  needs_you: "needs_me",
  held: "needs_me",
  failed: "failed",
  skipped: "idle",
  stopped: "idle",
};

/** A hook state's colour, as the ball's: done green, running accent, failed red, waiting on you amber, the rest grey. */
export function hookColor(state: HookRow["state"], theme: PluginTheme): string {
  const { colors } = theme;
  switch (state) {
    case "done":
      return colors.statusSuccess;
    case "running":
      return colors.accent;
    case "failed":
      return colors.statusDanger;
    case "needs_you":
    case "held":
      return colors.statusWarning;
    default:
      return colors.foregroundMuted;
  }
}

/**
 * The hooks of the task's current step with their state on this visit (decision 60), as the task's
 * Checks: one row each, its state's icon, the hook, and its result's first line, muted on the right.
 * Clicking a row opens it to the full detail and the hook's earlier runs; a failed row starts open.
 * Sessions open from the task's session rows only, and Done's buttons are in Your move (decision 62).
 * Hidden for a step without hooks. A result renders as markdown, its `attachment:` links resolved
 * against `files`.
 */
export function HookList({ hooks, theme, files }: { hooks: HookRow[]; theme: PluginTheme; files?: DocFiles }) {
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set(hooks.flatMap((h, i) => (h.state === "failed" ? [i] : []))));
  if (hooks.length === 0) return null;
  const toggle = (i: number) =>
    setOpen((was) => {
      const next = new Set(was);
      if (!next.delete(i)) next.add(i);
      return next;
    });
  return (
    <View>
      {hooks.map((hook, i) => (
        <HookRowView key={`${i}-${hook.name}`} hook={hook} theme={theme} files={files} open={open.has(i)} onToggle={() => toggle(i)} />
      ))}
    </View>
  );
}

function HookRowView({ hook, theme, files, open, onToggle }: { hook: HookRow; theme: PluginTheme; files?: DocFiles; open: boolean; onToggle: () => void }) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const firstLine = firstLineOf(hook.detail);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${hook.name}: ${STATE_LABEL[hook.state]}`}
        aria-expanded={open}
        onPress={onToggle}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.sm, minHeight: compact ? TOUCH_TARGET : 36, opacity: pressed ? 0.6 : 1 })}
      >
        <StatusMark theme={theme} tone={STATE_TONE[hook.state]} />
        <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium }}>{hook.name}</Text>
        <Text style={{ flex: 1, textAlign: "right", color: colors.foregroundMuted, fontSize: TYPE.meta }} numberOfLines={1}>
          {firstLine || STATE_LABEL[hook.state]}
        </Text>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
      </Pressable>
      {saysNoQaSetting(hook.detail) ? (
        <View style={{ paddingBottom: SPACE.sm }}>
          <LinkButton theme={theme} label="Set up QA recording" hint="Open Multitrack's settings, which has a sample project file" onPress={openTrackerSettings} />
        </View>
      ) : null}
      {open ? (
        <View style={{ gap: SPACE.sm, paddingBottom: SPACE.sm }}>
          {hook.detail ? <Detail theme={theme} text={hook.detail} files={files} /> : null}
          {hook.earlier.length > 0 ? <EarlierRuns hook={hook} theme={theme} files={files} /> : null}
        </View>
      ) : null}
    </View>
  );
}

/** A run's full result, as markdown, on a tint of its own so it reads as that row's content. */
function Detail({ theme, text, files }: { theme: PluginTheme; text: string; files?: DocFiles }) {
  return (
    <View testID="hook-detail" style={{ backgroundColor: theme.colors.surface1, padding: SPACE.sm, borderRadius: 6 }}>
      <Markdown source={text} theme={theme} files={files} />
    </View>
  );
}

/** A result's first line as plain text: a link reads as its label, code without its backticks. */
function firstLineOf(detail: string | null): string {
  return detail ? (plainText(detail).split("\n")[0] ?? "") : "";
}

/** The hook's earlier sessions in this step, folded until opened; each run opens to its full result. */
function EarlierRuns({ hook, theme, files }: { hook: HookRow; theme: PluginTheme; files?: DocFiles }) {
  const { colors } = theme;
  const [folded, setFolded] = useState(true);
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const label = `Earlier runs (${hook.earlier.length})`;
  return (
    <View style={{ gap: SPACE.xs }}>
      <Pressable accessibilityRole="button" accessibilityLabel={label} aria-expanded={!folded} onPress={() => setFolded(!folded)} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
        <Icon name={folded ? "ChevronRight" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{label}</Text>
      </Pressable>
      {folded
        ? null
        : hook.earlier.map((run, i) => {
            const color = hookColor(run.state, theme);
            const started = timeAgo(run.startedAt) ?? "";
            const opened = open.has(i);
            const toggle = () =>
              setOpen((was) => {
                const next = new Set(was);
                if (!next.delete(i)) next.add(i);
                return next;
              });
            return (
              <View key={`${i}-${run.startedAt}`} style={{ gap: SPACE.xs, paddingLeft: SPACE.md }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Run started ${started}: ${STATE_LABEL[run.state]}`}
                    aria-expanded={opened}
                    onPress={toggle}
                    style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: SPACE.sm }}
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{`Started ${started}`}</Text>
                    <StatusMark theme={theme} tone={STATE_TONE[run.state]} size={12} />
                    <Text style={{ color, fontSize: TYPE.meta, fontWeight: WEIGHT.medium }}>{STATE_LABEL[run.state]}</Text>
                    {run.detail ? (
                      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, flexShrink: 1 }} numberOfLines={1}>
                        {firstLineOf(run.detail)}
                      </Text>
                    ) : null}
                  </Pressable>
                </View>
                {opened && run.detail ? <Detail theme={theme} text={run.detail} files={files} /> : null}
              </View>
            );
          })}
    </View>
  );
}
