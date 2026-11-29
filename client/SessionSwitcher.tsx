import type { PluginTheme } from "@getpaseo/plugin";
import { useContext, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { flowRail, flowStrip } from "../shared/flow-strip.ts";
import type { TaskAgentView, TaskView } from "../shared/rpc.ts";
import { stepLabel, type Track } from "../shared/tracks.ts";
import { timeAgo } from "../shared/time.ts";
import { agentTone } from "./style.ts";
import { useTracks } from "./tracks.ts";
import { Compact, FlowCaption, FlowSegment, FlowStrip, type PressState, QuietLink, SPACE, StatusMark, type StatusTone, Tag, TOUCH_TARGET, TYPE, WEIGHT } from "./ui.tsx";
import { Icon } from "@getpaseo/plugin/client/react-native";

/**
 * Sessions this client has already seen, per task. Module-level so it survives the panel
 * remounting when Paseo switches agents. A reload treats every existing session as seen.
 */
const seenByTask = new Map<string, Set<string>>();

/** The rail's step names share one width, so the sessions line up under each other. */
const NAME_WIDTH = 76;

/**
 * The flow strip, which is also where the task's sessions are (decision 62). Closed, it's the strip as one
 * button with the session count. Pressed, it opens into a rail: the track's steps top to bottom, each
 * session on its step's line, and Workspace under them. Pressing a session opens it (with the Task panel);
 * the switcher never navigates on its own. A session that appears after the task was first shown here gets a
 * "new" mark until it's opened. Open or closed isn't remembered.
 */
export function SessionSwitcher({
  task,
  agents,
  theme,
  tone,
  here,
  needsYou,
  onOpen,
  onOpenWorkspace,
}: {
  task: TaskView;
  agents: TaskAgentView[];
  theme: PluginTheme;
  /** The task's status, which colours the current step. */
  tone: StatusTone;
  /** The session this panel sits beside. */
  here?: string;
  /** The session a wait the tracker can't answer is in: its row is marked as needing you. */
  needsYou?: string | null;
  /** Undefined when the host can't navigate; rows are then display-only. */
  onOpen?: (agentId: string) => void;
  onOpenWorkspace?: () => void;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const track = useTracks().find(task.trackId);
  const [open, setOpen] = useState(false);
  const [, rerender] = useState(0);
  // Seeded once, from the first load: these sessions existed before we looked. Idempotent if run twice.
  const [seen] = useState(() => {
    const known = seenByTask.get(task.id) ?? new Set(agents.map((a) => a.agentId));
    seenByTask.set(task.id, known);
    return known;
  });
  useEffect(() => {
    if (here) seen.add(here);
  }, [seen, here]);

  const strip = flowStrip(track, task.stepId);
  if (agents.length === 0) return <FlowStrip theme={theme} strip={strip} tone={tone} right={<Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>No sessions yet</Text>} />;

  const count = `${agents.length} ${agents.length === 1 ? "session" : "sessions"}`;
  const isNew = (agentId: string) => agentId !== here && !seen.has(agentId);
  const toggle = (label: string, icon: string) => (
    <>
      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{label}</Text>
      <Icon name={icon} size={14} color={colors.foregroundMuted} />
    </>
  );
  if (!open) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${strip.current}. Show ${count}`}
        aria-expanded={false}
        onPress={() => setOpen(true)}
        style={({ pressed }) => ({ minHeight: compact ? TOUCH_TARGET : undefined, justifyContent: "center", opacity: pressed ? 0.7 : 1 })}
      >
        <FlowStrip
          theme={theme}
          strip={strip}
          tone={tone}
          right={
            <>
              {agents.some((a) => isNew(a.agentId)) ? <Tag theme={theme} label="new" /> : null}
              {toggle(count, "ChevronDown")}
            </>
          }
        />
      </Pressable>
    );
  }

  const labels = sessionLabels(agents, track);
  const rail = flowRail(track, task.stepId, agents);
  const row = (agentId: string, step: string | null) => {
    const agent = agents.find((a) => a.agentId === agentId)!;
    return (
      <SessionRow
        key={agentId}
        theme={theme}
        agent={agent}
        label={labels.get(agentId) ?? "session"}
        step={step}
        here={agentId === here}
        needsYou={agentId === needsYou}
        isNew={isNew(agentId)}
        onPress={
          onOpen
            ? () => {
                seen.add(agentId);
                rerender((x) => x + 1);
                onOpen(agentId);
              }
            : undefined
        }
      />
    );
  };
  const name = (text: string, muted = false) => (
    <View style={{ width: NAME_WIDTH, minHeight: rowHeight(compact), justifyContent: "center" }}>
      <Text style={{ color: muted ? colors.foregroundMuted : colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium }} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
  return (
    <View style={{ gap: SPACE.sm }}>
      <FlowCaption
        theme={theme}
        strip={strip}
        right={
          <Pressable accessibilityRole="button" accessibilityLabel="Hide sessions" aria-expanded onPress={() => setOpen(false)} hitSlop={compact ? SPACE.md : undefined} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.sm, opacity: pressed ? 0.7 : 1 })}>
            {toggle("Hide sessions", "ChevronUp")}
          </Pressable>
        }
      />
      <View testID="session-rail" style={{ gap: SPACE.xs }}>
        {rail.lines.map((line) => (
          <View key={line.id} style={{ flexDirection: "row", gap: SPACE.sm }}>
            <FlowSegment theme={theme} state={line.state} tone={tone} vertical />
            {line.sessions.length === 0 ? (
              // A run of steps that ran no session is one muted line, as on the compact board.
              <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, flex: 1, paddingVertical: SPACE.xs }}>{line.names.join(" · ")}</Text>
            ) : (
              <>
                {name(line.names[0]!)}
                <View style={{ flex: 1 }}>{line.sessions.map((id) => row(id, line.names[0]!))}</View>
              </>
            )}
          </View>
        ))}
        {rail.outside.length > 0 ? (
          <View style={{ flexDirection: "row", gap: SPACE.sm }}>
            <View style={{ width: 4 }} />
            {name("Other", true)}
            <View style={{ flex: 1 }}>{rail.outside.map((id) => row(id, null))}</View>
          </View>
        ) : null}
      </View>
      {onOpenWorkspace ? (
        <View style={{ flexDirection: "row" }}>
          <QuietLink theme={theme} label="Workspace" hint="Open workspace" onPress={onOpenWorkspace} />
        </View>
      ) : null}
    </View>
  );
}

/** A rail row: 28 px, a touch target on a phone. */
function rowHeight(compact: boolean) {
  return compact ? TOUCH_TARGET : 28;
}

/** How the session list names each session: its step, hook or "ad-hoc", numbered from the second of a name on, oldest first. */
export function sessionLabels(agents: readonly TaskAgentView[], track: Track | undefined): Map<string, string> {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const agent of [...agents].sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
    const base = agent.role === "adhoc" ? "ad-hoc" : agent.hook ? agent.hook : agent.stepId ? stepLabel(track, agent.stepId) : "session";
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    labels.set(agent.agentId, n > 1 ? `${base} ${n}` : base);
  }
  return labels;
}

const STATE_LABEL: Record<TaskAgentView["state"], string> = {
  working: "working",
  permission: "waiting on you",
  finished: "finished",
  failed: "failed",
  canceled: "stopped",
  archived: "archived",
};

/** A session's state in a word or two: what it reported, else where it stands. */
export function sessionState(agent: Pick<TaskAgentView, "state" | "outcome">, needsYou = false): string {
  return needsYou ? "needs you" : agent.outcome ? `reported ${agent.outcome.kind}` : STATE_LABEL[agent.state];
}

/** One session on its step's line. A session named after its step reads as its state; a hook, a second run or an ad-hoc one keeps its name. */
function SessionRow({
  theme,
  agent,
  label,
  step,
  here,
  needsYou,
  isNew,
  onPress,
}: {
  theme: PluginTheme;
  agent: TaskAgentView;
  label: string;
  /** The name of the step whose line the row is on; null for a session outside the track's steps. */
  step: string | null;
  here: boolean;
  needsYou: boolean;
  isNew: boolean;
  onPress?: () => void;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const status = agent.outcome ? `reported ${agent.outcome.kind}` : agent.state;
  const tone = needsYou ? "needs_me" : agentTone(agent);
  const state = sessionState(agent, needsYou);
  const named = label !== step;
  const muted = { color: colors.foregroundMuted, fontSize: TYPE.meta };
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={here ? `${label} session, open here, ${status}` : `Open ${label} session, ${status}${isNew ? ", new" : ""}`}
      aria-current={here ? "true" : undefined}
      aria-disabled={here || !onPress}
      disabled={here || !onPress}
      onPress={onPress}
      style={({ pressed, hovered }: PressState) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: SPACE.sm,
        minHeight: rowHeight(compact),
        borderRadius: 6,
        backgroundColor: hovered && !here && onPress ? colors.surface1 : "transparent",
        opacity: agent.state === "archived" ? 0.5 : pressed ? 0.7 : 1,
      })}
    >
      <StatusMark theme={theme} tone={tone} />
      <Text style={{ color: named ? colors.foreground : tone === "needs_me" ? colors.statusWarning : colors.foregroundMuted, fontSize: compact ? TYPE.body : TYPE.row, fontWeight: named ? WEIGHT.medium : WEIGHT.regular, flexShrink: 1 }} numberOfLines={1}>
        {named ? label : state}
      </Text>
      {here ? <Tag theme={theme} label="This session" /> : null}
      {isNew ? <Tag theme={theme} label="new" /> : null}
      <Text style={[muted, { flex: 1, textAlign: "right" }, named && tone === "needs_me" ? { color: colors.statusWarning } : null]} numberOfLines={1}>
        {[named ? state : null, timeAgo(agent.startedAt)].filter(Boolean).join(" · ")}
      </Text>
      {onPress && !here ? <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} /> : <View style={{ width: 14 }} />}
    </Pressable>
  );
}
