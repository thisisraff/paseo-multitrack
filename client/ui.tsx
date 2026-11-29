import type { PluginSvgIcon, PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { ActivityIndicator, Animated, Easing, Platform, Pressable, Text, type TextStyle, View } from "react-native";
import { errorMessage } from "../shared/errors.ts";
import type { FlowStrip as FlowStripModel, SegmentState } from "../shared/flow-strip.ts";
import { Menu } from "./popover.tsx";
import { hasDom, onDocumentKeyDown, setTitle } from "./web.ts";

/** What a Pressable's style callback gets. react-native-web adds `hovered`; React Native's types leave it out. */
export type PressState = { pressed: boolean; hovered?: boolean };

/** The icon of every Open session control, so the action looks the same wherever it appears. */
export const OPEN_SESSION_ICON = "SquareTerminal";

/** The type scale (decision 62): every font size in the client is one of these. */
export const TYPE = { small: 11, meta: 12, row: 13, body: 14, title: 16, page: 20 } as const;

export const WEIGHT = { regular: "400", medium: "500", semibold: "600" } as const;

/** The 4-point spacing grid: every padding, margin and gap in the client is one of these. */
export const SPACE = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, xxxl: 32 } as const;

export type StatusTone = "needs_me" | "working" | "failed" | "done" | "idle";

const STATUS_ICON: Record<StatusTone, string> = {
  needs_me: "CircleDot",
  working: "LoaderCircle",
  failed: "CircleX",
  done: "CircleCheck",
  idle: "Circle",
};

/** A task's or a session's state as a host icon in its status colour. The working loader spins, so running work stands out from waiting work. */
export function StatusMark({ theme, tone, size = 14 }: { theme: PluginTheme; tone: StatusTone; size?: number }) {
  const color = toneColor(theme, tone);
  const icon = <Icon name={STATUS_ICON[tone]} size={size} color={color} />;
  return tone === "working" ? <Spin>{icon}</Spin> : icon;
}

/** Turns its child once every 1.2 s. Animated rather than CSS: Paseo's web styles don't compile keyframes. */
function Spin({ children }: { children: ReactNode }) {
  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(turn, { toValue: 1, duration: 1200, easing: Easing.linear, useNativeDriver: Platform.OS !== "web" }));
    loop.start();
    return () => loop.stop();
  }, [turn]);
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  return <Animated.View style={{ transform: [{ rotate }] }}>{children}</Animated.View>;
}

/** Fades its child down and back every 1.6 s: the flow strip's running step. Animated for the same reason as Spin. */
function Pulse({ children }: { children: ReactNode }) {
  const fade = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const step = (toValue: number) => Animated.timing(fade, { toValue, duration: 800, easing: Easing.inOut(Easing.ease), useNativeDriver: Platform.OS !== "web" });
    const loop = Animated.loop(Animated.sequence([step(0.4), step(1)]));
    loop.start();
    return () => loop.stop();
  }, [fade]);
  return <Animated.View style={{ flex: 1, opacity: fade }}>{children}</Animated.View>;
}

/** Smallest touch target on compact layouts (Apple's 44pt guideline). */
export const TOUCH_TARGET = 44;

/**
 * True inside a compact layout (a phone). Controls read it to grow to a 44pt touch target, so
 * surfaces set it once instead of threading `compact` through every button. Desktop keeps the default.
 */
export const Compact = createContext(false);

/** Grows a text control's hit area to the touch target without changing how it looks. */
function touchSlop(compact: boolean) {
  return compact ? { top: 12, bottom: 12, left: 8, right: 8 } : undefined;
}

/** Main buttons on a phone are this tall. */
export const PHONE_BUTTON = 48;

/**
 * True inside the task detail (the Task panel and the board's detail pane), where desktop buttons get
 * the decision's heights: primary 40, secondary 36, quiet and destructive 32. Elsewhere they keep their size.
 */
export const TaskDetailScope = createContext(false);

/**
 * The four button roles (decision 62): `primary`, the state's one filled button, accent with
 * accentForeground text; `secondary`, surface2 without a border; `quiet`, muted text; `destructive`,
 * danger text. `danger` is filled danger and belongs only inside a confirmation (ConfirmStrip).
 */
export type ButtonKind = "primary" | "secondary" | "quiet" | "destructive" | "danger";

const DETAIL_HEIGHT: Record<ButtonKind, number> = { primary: 40, danger: 40, secondary: 36, quiet: 32, destructive: 32 };

export function Button({
  theme,
  label,
  onPress,
  kind = "secondary",
  disabled,
  pending,
  hint,
  icon,
  fullWidth = false,
  focusRef,
  onSurface2 = false,
}: {
  theme: PluginTheme;
  label: string;
  onPress: () => void;
  kind?: ButtonKind;
  disabled?: boolean;
  /** While its action runs: the button is disabled and shows this with a spinner ("Checking deploy target…"). */
  pending?: string;
  /** Read by screen readers instead of `label`, when the label alone is ambiguous. */
  hint?: string;
  /** A Lucide icon name shown before the label. */
  icon?: string;
  /** Spans its row, label centred; 48 tall on compact layouts. */
  fullWidth?: boolean;
  focusRef?: Ref<View>;
  /** A secondary on a surface2 strip (a confirmation) fills with surface1, so it still reads as a button. */
  onSurface2?: boolean;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const inDetail = useContext(TaskDetailScope);
  const off = disabled || !!pending;
  // A disabled primary reads as not yet possible, not as a faded version of the one action.
  const mutedPrimary = kind === "primary" && off;
  const bg = mutedPrimary ? colors.surface2 : kind === "primary" ? colors.accent : kind === "danger" ? colors.statusDanger : kind === "secondary" ? (onSurface2 ? colors.surface1 : colors.surface2) : "transparent";
  const fg = mutedPrimary
    ? colors.foregroundMuted
    : kind === "primary" || kind === "danger"
      ? colors.accentForeground
      : kind === "quiet"
        ? colors.foregroundMuted
        : kind === "destructive"
          ? colors.statusDanger
          : colors.foreground;
  const text = kind === "quiet" || kind === "destructive";
  const height = compact ? (fullWidth ? PHONE_BUTTON : TOUCH_TARGET) : inDetail ? DETAIL_HEIGHT[kind] : undefined;
  return (
    <Pressable
      ref={focusRef}
      accessibilityRole="button"
      accessibilityLabel={hint ?? label}
      disabled={off}
      onPress={onPress}
      style={({ pressed }) => ({
        backgroundColor: bg,
        opacity: off && !mutedPrimary ? 0.5 : pressed ? 0.8 : 1,
        paddingHorizontal: text ? SPACE.sm : SPACE.md,
        paddingVertical: SPACE.sm,
        borderRadius: 6,
        flexDirection: "row",
        alignItems: "center",
        gap: SPACE.sm,
        ...(fullWidth ? { alignSelf: "stretch" as const, justifyContent: "center" as const } : null),
        ...(height ? { minHeight: height, justifyContent: "center" as const } : null),
      })}
    >
      {pending ? <ActivityIndicator size="small" color={fg} /> : icon ? <Icon name={icon} size={14} color={fg} /> : null}
      <Text style={{ color: fg, fontWeight: WEIGHT.medium, fontSize: compact && fullWidth ? TYPE.body : TYPE.row }}>{pending ?? label}</Text>
    </Pressable>
  );
}

/**
 * Confirm in place (decision 62): replaces an action's row, in the same spot, with the question, one
 * line of consequence, Cancel and the verb, filled accent when it moves work forward and filled danger
 * when it destroys. Focus starts on Cancel and, on the web, Escape cancels. `children` hold the facts
 * the verb acts on (a merge's branches and commit, a deploy's command), so it sends exactly what's shown.
 */
export function ConfirmStrip({
  theme,
  icon,
  question,
  consequence,
  verb,
  tone,
  busy,
  disabled = false,
  error,
  onConfirm,
  onCancel,
  children,
}: {
  theme: PluginTheme;
  icon: string;
  question: string;
  consequence?: string | null;
  verb: string;
  tone: "forward" | "destroy";
  /** The verb's spinner label while it runs ("Merging…"). */
  busy?: string | false;
  disabled?: boolean;
  error?: unknown;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}) {
  const { colors } = theme;
  const cancel = useRef<View>(null);
  const latestCancel = useRef(onCancel);
  latestCancel.current = onCancel;
  useEffect(() => {
    (cancel.current as { focus?: () => void } | null)?.focus?.();
    return onDocumentKeyDown((event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      latestCancel.current();
    });
  }, []);
  return (
    <View accessibilityLabel={question} style={{ backgroundColor: colors.surface2, borderRadius: 8, padding: SPACE.md, gap: SPACE.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
        <Icon name={icon} size={16} color={tone === "destroy" ? colors.statusDanger : colors.foreground} />
        <Text style={{ flex: 1, color: colors.foreground, fontSize: TYPE.body, fontWeight: WEIGHT.semibold }}>{question}</Text>
      </View>
      {consequence ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{consequence}</Text> : null}
      {children}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: SPACE.sm }}>
        <Button theme={theme} kind="secondary" onSurface2 label="Cancel" focusRef={cancel} disabled={!!busy} onPress={onCancel} />
        <Button theme={theme} kind={tone === "destroy" ? "danger" : "primary"} label={verb} pending={busy || undefined} disabled={disabled} onPress={onConfirm} />
      </View>
      <ErrorText theme={theme} error={error} />
    </View>
  );
}

/** A small `surface2` tag beside a name: "This session", "new". A `tone` colours it with a status colour ("default", "no qa"). */
export function Tag({ theme, label, tone }: { theme: PluginTheme; label: string; tone?: "success" | "warning" | "danger" }) {
  const color = tone ? theme.colors[tone === "success" ? "statusSuccess" : tone === "warning" ? "statusWarning" : "statusDanger"] : undefined;
  return (
    <View style={{ backgroundColor: color ? tint(color) : theme.colors.surface2, borderRadius: 4, paddingHorizontal: SPACE.xs }}>
      <Text style={{ color: color ?? theme.colors.foregroundMuted, fontSize: TYPE.small, fontWeight: WEIGHT.medium }}>{label}</Text>
    </View>
  );
}

/**
 * The status line (decision 62): a tile with the status mark, the reason in its status colour and since when,
 * then what Open leads to: the session's title and name, or the workspace's task and project. `onOpen` makes the
 * whole tile the one Open button, the same in every state, with an Open step tinted in the status colour.
 */
export function StatusLine({
  theme,
  tone,
  reason,
  since,
  icon,
  title,
  place,
  here,
  onOpen,
  openHint = "Open session",
}: {
  theme: PluginTheme;
  tone: StatusTone;
  reason: string;
  since?: string | null;
  icon?: string;
  /** What the session behind the status is doing (its title), shown first when there is one. */
  title?: string | null;
  /** Where Open goes: the session's name, or the task and project of its workspace. */
  place?: string | null;
  /** The session behind the status is the one the panel sits beside: tagged This session. */
  here?: boolean;
  onOpen?: () => void;
  openHint?: string;
}) {
  const { colors } = theme;
  // Working here is green with a pulsing edge and plain text: busy and fine, not an orange that reads like the action buttons.
  const working = tone === "working";
  const color = working ? colors.statusSuccess : toneColor(theme, tone);
  const mark = icon ? <Icon name={icon} size={12} color={color} /> : working ? <Spin><Icon name={STATUS_ICON.working} size={12} color={color} /></Spin> : <StatusMark theme={theme} tone={tone} size={12} />;
  const edge = <View style={{ flex: 1, backgroundColor: color }} />;
  const info = (
    <View style={{ flex: 1, padding: SPACE.md, gap: SPACE.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
        {mark}
        <Text style={{ flex: 1, color: working ? colors.foreground : color, fontSize: TYPE.row, fontWeight: WEIGHT.semibold }}>{reason}</Text>
        {since ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{since}</Text> : null}
      </View>
      {title ? <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.semibold }}>{title}</Text> : null}
      {place || here ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: SPACE.xs }}>
          {place ? <Text style={title ? { color: colors.foregroundMuted, fontSize: TYPE.meta } : { color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.semibold }}>{place}</Text> : null}
          {here ? <Tag theme={theme} label="This session" /> : null}
        </View>
      ) : null}
    </View>
  );
  const tile = { flexDirection: "row", backgroundColor: colors.surface2, borderRadius: 9, overflow: "hidden" } as const;
  const left = (
    <>
      <View style={{ width: 3 }}>{working ? <Pulse>{edge}</Pulse> : edge}</View>
      {info}
    </>
  );
  if (!onOpen) return <View style={tile}>{left}</View>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={openHint} onPress={onOpen} style={({ pressed }) => [tile, { opacity: pressed ? 0.6 : 1 }]}>
      {left}
      {/* Working keeps a neutral Open: the pulsing edge already says "busy", and a tinted button would read as "act now". */}
      <View style={{ width: 64, alignItems: "center", justifyContent: "center", gap: SPACE.xs, backgroundColor: tint(toneColor(theme, tone === "working" ? "idle" : tone)) }}>
        <Icon name={OPEN_SESSION_ICON} size={20} color={colors.foreground} />
        <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.semibold }}>Open</Text>
      </View>
    </Pressable>
  );
}

/** A translucent version of a #rrggbb color (other formats pass through). */
export function tint(color: string): string {
  return /^#[0-9a-f]{6}$/i.test(color) ? `${color}33` : color;
}

/**
 * Your move's decision (decision 62): status line, a one-sentence headline, an optional muted context
 * line, the state's own body, and its actions. It's the page's only container.
 */
export function DecisionBlock({
  theme,
  status,
  headline,
  context,
  children,
  actions,
}: {
  theme: PluginTheme;
  status?: ReactNode;
  headline?: string | null;
  context?: string | null;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  return (
    <View testID="your-move" style={{ gap: SPACE.md, backgroundColor: colors.surface1, borderRadius: 10, padding: SPACE.lg }}>
      {status}
      {headline ? <Text style={{ color: colors.foreground, fontSize: compact ? TYPE.title : TYPE.body, fontWeight: WEIGHT.semibold }}>{headline}</Text> : null}
      {context ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{context}</Text> : null}
      {children}
      {actions}
    </View>
  );
}

/** A decision's buttons: the full-width primary, then at most two secondaries side by side. */
export function ActionRow({ primary, secondaries = [], stack = false }: { primary?: ReactNode; secondaries?: ReactNode[]; /** Secondaries one under the other, for labels too long to share a row ("Done with Deploy → Done"). */ stack?: boolean }) {
  const shown = secondaries.filter(Boolean);
  if (!primary && shown.length === 0) return null;
  return (
    <View style={{ gap: SPACE.sm }}>
      {primary}
      {shown.length > 0 ? (
        <View style={{ flexDirection: stack ? "column" : "row", gap: SPACE.sm }}>
          {shown.map((s, i) => (
            <View key={i} style={stack ? undefined : { flex: 1, minWidth: 0 }}>
              {s}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/** A link that leaves the panel (decision 62): foreground text with an up-right arrow, never accent. */
export function QuietLink({ theme, label, hint, onPress }: { theme: PluginTheme; label: string; hint?: string; onPress: () => void }) {
  const compact = useContext(Compact);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={hint ?? label}
      onPress={onPress}
      hitSlop={touchSlop(compact)}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.xs, opacity: pressed ? 0.6 : 1, paddingVertical: SPACE.xs })}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: TYPE.meta, fontWeight: WEIGHT.medium }}>{label}</Text>
      <Icon name="ArrowUpRight" size={12} color={theme.colors.foreground} />
    </Pressable>
  );
}

/** A sub-view's header: back to the task (‹ KEY) and a centred title. */
export function SubViewHeader({ theme, back, title, onBack, right }: { theme: PluginTheme; back: string; title: string; onBack: () => void; right?: ReactNode }) {
  const compact = useContext(Compact);
  const { colors } = theme;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", minHeight: compact ? 56 : 40 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Back to ${back}`}
        onPress={onBack}
        hitSlop={touchSlop(compact)}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.xs, opacity: pressed ? 0.6 : 1, zIndex: 1 })}
      >
        <Icon name="ChevronLeft" size={16} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.row, fontWeight: WEIGHT.medium }}>{back}</Text>
      </Pressable>
      <Text style={{ position: "absolute", left: 0, right: 0, textAlign: "center", color: colors.foreground, fontSize: TYPE.body, fontWeight: WEIGHT.semibold }} numberOfLines={1}>
        {title}
      </Text>
      {right ? <View style={{ flex: 1, alignItems: "flex-end", zIndex: 1 }}>{right}</View> : null}
    </View>
  );
}

/**
 * One step of the flow strip, or of the session rail when `vertical`. A passed step is the done green held back,
 * so the colour fills toward Done; the running step is the full green and pulses, brighter than the steps
 * behind it; a step that needs you or failed takes its status colour and stays still. Done is all passed.
 */
export function FlowSegment({ theme, state, tone, vertical = false, label }: { theme: PluginTheme; state: SegmentState; tone: StatusTone; vertical?: boolean; label?: string }) {
  const { colors } = theme;
  const shape = vertical ? ({ width: 4, alignSelf: "stretch" } as const) : ({ flex: 1, height: 4 } as const);
  const running = state === "current" && tone === "working";
  const passed = state === "passed" || (state === "current" && tone === "done");
  const fill = { flex: 1, borderRadius: 2, backgroundColor: state === "future" ? colors.border : passed || running ? colors.statusSuccess : toneColor(theme, tone), opacity: passed ? 0.7 : 1 };
  return (
    <View accessibilityLabel={label} style={shape}>
      {running ? (
        <Pulse>
          <View style={fill} />
        </Pulse>
      ) : (
        <View style={fill} />
      )}
    </View>
  );
}

/** "Step · next X" under the flow strip, with whatever sits at the line's end. */
export function FlowCaption({ theme, strip, right }: { theme: PluginTheme; strip: FlowStripModel; right?: ReactNode }) {
  const { colors } = theme;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
      <Text style={{ fontSize: TYPE.meta, flex: 1 }} numberOfLines={1}>
        <Text style={{ color: colors.foreground, fontWeight: WEIGHT.medium }}>{strip.current}</Text>
        {strip.next ? <Text style={{ color: colors.foregroundMuted }}>{` · next ${strip.next}`}</Text> : null}
      </Text>
      {right}
    </View>
  );
}

/** Where the task stands in its track: one 4 px segment per step, then "Step · next X". */
export function FlowStrip({ theme, strip, tone, right }: { theme: PluginTheme; strip: FlowStripModel; tone: StatusTone; right?: ReactNode }) {
  return (
    <View style={{ gap: SPACE.xs }}>
      <View testID="flow-strip" style={{ flexDirection: "row", gap: SPACE.xs }}>
        {strip.segments.map((s) => (
          <FlowSegment key={s.id} theme={theme} state={s.state} tone={tone} label={`${s.id}: ${s.state}`} />
        ))}
      </View>
      <FlowCaption theme={theme} strip={strip} right={right} />
    </View>
  );
}

/** A status tone's colour: needs you warning, working accent, failed danger, done success, the rest muted. */
export function toneColor(theme: PluginTheme, tone: StatusTone): string {
  const { colors } = theme;
  return tone === "needs_me" ? colors.statusWarning : tone === "working" ? colors.accent : tone === "failed" ? colors.statusDanger : tone === "done" ? colors.statusSuccess : colors.foregroundMuted;
}

/**
 * A square outlined button holding a Lucide icon by name (Open session, Open workspace), or inline SVG. `hint` names it for
 * screen readers. `outlinedAccent` draws attention to it without filling it.
 */
export function IconButton({
  theme,
  icon,
  hint,
  onPress,
  disabled = false,
  outlinedAccent = false,
  bare = false,
  size: fixed,
  tooltip = false,
  "aria-haspopup": haspopup,
  "aria-expanded": expanded,
}: {
  theme: PluginTheme;
  icon: string | PluginSvgIcon;
  hint: string;
  onPress: () => void;
  disabled?: boolean;
  outlinedAccent?: boolean;
  /** No border: the icon alone, keeping the square's hit area (a phone pane's Close). */
  bare?: boolean;
  /** Overrides the 30 (44 on compact) square, e.g. 44×40 in a phone's action row. */
  size?: { width: number; height: number };
  /** Shows `hint` on hover, on the web: for an icon whose meaning isn't obvious (the snooze button's Park). */
  tooltip?: boolean;
  /** For a button that opens a menu, so a screen reader says so and whether it's open (More). */
  "aria-haspopup"?: "menu";
  "aria-expanded"?: boolean;
}) {
  const compact = useContext(Compact);
  const { colors } = theme;
  const side = compact ? TOUCH_TARGET : 30;
  return (
    <Pressable
      ref={tooltip ? (node: unknown) => setTitle(node, hint) : undefined}
      accessibilityRole="button"
      accessibilityLabel={hint}
      aria-haspopup={haspopup}
      aria-expanded={expanded}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        width: fixed?.width ?? side,
        height: fixed?.height ?? side,
        borderRadius: 6,
        borderWidth: bare ? 0 : 1,
        borderColor: outlinedAccent ? colors.accent : colors.border,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      })}
    >
      {typeof icon === "string" ? <Icon name={icon} size={15} color={outlinedAccent ? colors.accent : colors.foreground} /> : <Icon icon={icon} size={15} color={outlinedAccent ? colors.accent : colors.foreground} />}
    </Pressable>
  );
}

/**
 * A filter pick. `needsYou` > 0 adds a count of what needs you there, as the Task panel's "Needs you (3)" marks it.
 * `radio`: one choice of a `radiogroup`, marked checked rather than selected (decision 78). `toggle`: an on/off filter, marked pressed.
 */
export function Chip({
  theme,
  label,
  selected,
  onPress,
  disabled,
  needsYou = 0,
  radio = false,
  toggle = false,
}: {
  theme: PluginTheme;
  label: string;
  selected: boolean;
  onPress: () => void;
  disabled?: boolean;
  needsYou?: number;
  radio?: boolean;
  toggle?: boolean;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  return (
    <Pressable
      accessibilityRole={radio ? "radio" : "button"}
      accessibilityLabel={needsYou > 0 ? `${label}, ${needsYou} ${needsYou === 1 ? "needs" : "need"} you` : label}
      aria-disabled={disabled}
      {...(radio ? { "aria-checked": selected } : toggle ? { "aria-pressed": selected } : { "aria-selected": selected })}
      disabled={disabled}
      onPress={onPress}
      style={{
        opacity: disabled ? 0.5 : 1,
        // A pick is grey, not accent: the form's one filled button stays its only green (decision 62).
        borderColor: colors.border,
        backgroundColor: selected ? colors.surface2 : "transparent",
        borderWidth: 1,
        borderRadius: 999,
        paddingHorizontal: SPACE.md,
        paddingVertical: SPACE.xs,
        flexDirection: "row",
        alignItems: "center",
        gap: SPACE.sm,
        ...(compact ? { minHeight: TOUCH_TARGET, paddingHorizontal: SPACE.lg } : null),
      }}
    >
      <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: selected ? WEIGHT.medium : WEIGHT.regular }}>{label}</Text>
      {needsYou > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
          <StatusMark theme={theme} tone="needs_me" size={12} />
          <Text style={{ color: colors.foreground, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>{needsYou}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

/** "17 files +446 −69", or "+446 −69" without the file count, with the added lines green and the removed ones red, as GitHub writes a diff's size. */
export function DiffSize({ theme, size, style, files = true }: { theme: PluginTheme; size: { files: number; additions: number; deletions: number }; style: TextStyle; /** The PR line leaves the file count out so it fits a narrow panel. */ files?: boolean }) {
  return (
    <View style={{ flexDirection: "row", gap: SPACE.xs }}>
      {files ? <Text style={style}>{`${size.files} ${size.files === 1 ? "file" : "files"}`}</Text> : null}
      <Text style={[style, { color: theme.colors.statusSuccess }]}>{`+${size.additions}`}</Text>
      <Text style={[style, { color: theme.colors.statusDanger }]}>{`−${size.deletions}`}</Text>
    </View>
  );
}

/** The one heading style of the pane and forms: sentence case, 13/600, with an optional muted count. */
/**
 * A heading's count, in a pill so it reads as a number about the section and not as part of its title. A digit
 * has nothing below the baseline, so centred as a line of text it sits low in the pill: the bottom padding lifts
 * it back to the middle. Tabular digits, so a 1 is centred as a 3 is.
 */
export function CountPill({ theme, count }: { theme: PluginTheme; count: number }) {
  return (
    <View style={{ minWidth: 20, height: 18, paddingHorizontal: SPACE.xs, paddingBottom: 1, borderRadius: 999, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.surface2 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: TYPE.small, lineHeight: 13, fontWeight: WEIGHT.semibold, fontVariant: ["tabular-nums"] }}>{count}</Text>
    </View>
  );
}

export function SectionTitle({ theme, title, count }: { theme: PluginTheme; title: string; count?: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
      <Text style={{ color: theme.colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.semibold }}>{title}</Text>
      {count !== undefined ? <CountPill theme={theme} count={count} /> : null}
    </View>
  );
}

export function Section({ theme, title, count, children }: { theme: PluginTheme; title: string; count?: number; children: ReactNode }) {
  return (
    <View style={{ gap: SPACE.sm }}>
      <SectionTitle theme={theme} title={title} count={count} />
      {children}
    </View>
  );
}

/** Disclosure rows are this tall on desktop; on compact layouts, PHONE_BUTTON. */
const DISCLOSURE_ROW = 44;

/**
 * A folded reference row (Definition, Attachments, Step, Timeline): a title, an optional count, a
 * muted summary on the right, and its content below once opened. Closed content stays mounted, so
 * unsaved edits survive. `onPress` replaces the toggle (a phone opens the definition full screen);
 * `right` sits beside the row rather than in it, so a link there isn't a button inside a button.
 */
export function DisclosureRow({
  theme,
  title,
  count,
  summary,
  detail,
  label = title,
  right,
  initiallyOpen = false,
  onPress,
  onToggle,
  children,
}: {
  theme: PluginTheme;
  title: string;
  count?: number;
  summary?: string | null;
  /** Under the title, inside the toggle (a project's path and chips). */
  detail?: ReactNode;
  /** The toggle's accessible name, when `detail` says more than the title. */
  label?: string;
  right?: ReactNode;
  initiallyOpen?: boolean;
  onPress?: () => void;
  /** Told when the row opens or closes in place, e.g. to fetch what it shows only while open. */
  onToggle?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(initiallyOpen);
  const compact = useContext(Compact);
  const { colors } = theme;
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: colors.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          aria-expanded={expanded}
          onPress={
            onPress ??
            (() => {
              setExpanded(!expanded);
              onToggle?.(!expanded);
            })
          }
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: SPACE.sm,
            minHeight: compact ? PHONE_BUTTON : DISCLOSURE_ROW,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          {detail ? (
            <View style={{ flex: 1, minWidth: 0, gap: SPACE.xs, paddingVertical: SPACE.sm }}>
              <Text style={{ color: colors.foreground, fontSize: compact ? TYPE.body : TYPE.row, fontWeight: WEIGHT.medium }}>{title}</Text>
              {detail}
            </View>
          ) : (
            <Text style={{ color: colors.foreground, fontSize: compact ? TYPE.body : TYPE.row, fontWeight: WEIGHT.medium }}>{title}</Text>
          )}
          {count !== undefined ? <CountPill theme={theme} count={count} /> : null}
          {detail ? null : <View style={{ flex: 1 }} />}
          {summary ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: compact ? TYPE.row : TYPE.meta, flexShrink: 1 }} numberOfLines={1}>
              {summary}
            </Text>
          ) : null}
          {/* › drills into a sub-view (onPress); ⌄ folds in place. */}
          <Icon name={onPress ? "ChevronRight" : expanded ? "ChevronUp" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
        </Pressable>
        {right}
      </View>
      <View style={{ gap: SPACE.sm, paddingBottom: SPACE.md, display: expanded ? "flex" : "none" }}>{children}</View>
    </View>
  );
}

/**
 * One answer option: a full-width radio (or checkbox, `multi`) row with its label, a Recommended tag
 * and its description. Selected: accent border on surface2.
 */
export function OptionRow({
  theme,
  label,
  description,
  recommended = false,
  selected,
  multi = false,
  disabled = false,
  onPress,
  focusRef,
}: {
  theme: PluginTheme;
  label: string;
  description?: string | null;
  recommended?: boolean;
  selected: boolean;
  multi?: boolean;
  disabled?: boolean;
  onPress: () => void;
  focusRef?: Ref<View>;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const mark = multi ? (selected ? "SquareCheck" : "Square") : selected ? "CircleDot" : "Circle";
  return (
    <Pressable
      ref={focusRef}
      accessibilityRole={multi ? "checkbox" : "radio"}
      accessibilityLabel={recommended ? `${label} (recommended)` : label}
      aria-checked={selected}
      aria-disabled={disabled}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "flex-start",
        gap: SPACE.md,
        paddingHorizontal: SPACE.md,
        paddingVertical: compact ? SPACE.md : SPACE.sm,
        minHeight: compact ? TOUCH_TARGET : undefined,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? colors.foregroundMuted : colors.border,
        backgroundColor: selected ? colors.surface2 : "transparent",
        opacity: disabled ? 0.5 : pressed ? 0.8 : 1,
      })}
    >
      <View style={{ height: 20, justifyContent: "center" }}>
        <Icon name={mark} size={16} color={selected ? colors.foreground : colors.foregroundMuted} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: SPACE.xs }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: SPACE.sm }}>
          <Text style={{ color: colors.foreground, fontSize: compact ? TYPE.body : TYPE.row, fontWeight: WEIGHT.medium, lineHeight: 20 }}>{label}</Text>
          {recommended ? (
            <View style={{ backgroundColor: colors.surface2, borderRadius: 4, paddingHorizontal: SPACE.sm }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, fontWeight: WEIGHT.medium }}>Recommended</Text>
            </View>
          ) : null}
        </View>
        {description ? <Text style={{ color: colors.foregroundMuted, fontSize: compact ? TYPE.row : TYPE.meta }}>{description}</Text> : null}
      </View>
    </Pressable>
  );
}

export interface PickerStep {
  id: string;
  name: string;
  /** Who lets a task out: "You", "Approval", or null. */
  gate: string | null;
  /** The task's step: tagged Now, and not pickable. */
  current: boolean;
}

/**
 * Where to move a task: a Track dropdown (hidden with one track), then the track's steps as radio
 * rows, the task's own tagged Now. Presentational: the caller holds the pick and confirms it.
 */
export function StepPicker({
  theme,
  tracks,
  trackId,
  onTrack,
  steps,
  picked,
  onPick,
}: {
  theme: PluginTheme;
  tracks: readonly { id: string; name: string }[];
  trackId: string;
  onTrack: (id: string) => void;
  steps: readonly PickerStep[];
  picked: string | null;
  onPick: (id: string) => void;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const rowHeight = compact ? TOUCH_TARGET : 36;
  return (
    <View style={{ gap: SPACE.md }}>
      {tracks.length > 1 ? (
        <View style={{ gap: SPACE.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta, fontWeight: WEIGHT.semibold }}>Track</Text>
          <Dropdown theme={theme} label="Track" fullWidth options={tracks.map((t) => ({ id: t.id, label: t.name }))} value={trackId} onChange={(id) => id && onTrack(id)} />
        </View>
      ) : null}
      <View accessibilityRole="radiogroup">
        {steps.map((c) => {
          const selected = picked === c.id;
          return (
            <Pressable
              key={c.id}
              accessibilityRole="radio"
              accessibilityLabel={c.name}
              aria-checked={selected}
              aria-disabled={c.current}
              disabled={c.current}
              onPress={() => onPick(c.id)}
              style={({ pressed, hovered }: PressState) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: SPACE.md,
                paddingHorizontal: SPACE.sm,
                minHeight: rowHeight,
                borderRadius: 6,
                backgroundColor: selected || (hovered && !c.current) ? colors.surface1 : "transparent",
                opacity: pressed ? 0.7 : 1,
              })}
            >
              <Icon name={selected ? "CircleDot" : "Circle"} size={16} color={selected ? colors.foreground : colors.foregroundMuted} />
              <Text style={{ color: colors.foreground, fontSize: compact ? TYPE.body : TYPE.row, flex: 1, fontWeight: selected ? WEIGHT.medium : WEIGHT.regular }} numberOfLines={1}>
                {c.name}
              </Text>
              {c.current ? (
                <View style={{ backgroundColor: colors.surface2, borderRadius: 4, paddingHorizontal: SPACE.sm }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, fontWeight: WEIGHT.medium }}>Now</Text>
                </View>
              ) : c.gate ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{c.gate}</Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function ErrorText({ theme, error }: { theme: PluginTheme; error: unknown }) {
  if (!error) return null;
  return <Text style={{ color: theme.colors.statusDanger }}>{errorMessage(error)}</Text>;
}

/** A refresh that failed while the page is still showing what it last loaded: the page stays, so nothing typed is lost. */
export function RefreshError({ theme, error, retrying, onRetry }: { theme: PluginTheme; error: unknown; retrying: boolean; onRetry: () => void }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: SPACE.sm }}>
      <ErrorText theme={theme} error={error} />
      <Button theme={theme} label="Try again" pending={retrying ? "Trying again…" : undefined} onPress={onRetry} />
    </View>
  );
}

export function inputStyle(theme: PluginTheme) {
  return {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: SPACE.md,
    paddingVertical: SPACE.sm,
  } as const;
}

/** What a track that merges on its own does: Track settings shows it, and the "Merges on its own" label on hover. */
export const MERGES_EXPLAINED = "Merge steps merge the task's PR with nobody looking once its checks pass. A PR closed without merging ends its task. Tasks here come only from PRs.";

/** The muted "Merges on its own" next to a track's name, explained on hover where there is one (the web). */
export function MergesLabel({ theme, style }: { theme: PluginTheme; style?: TextStyle }) {
  return (
    <Text ref={(node: unknown) => setTitle(node, MERGES_EXPLAINED)} accessibilityHint={MERGES_EXPLAINED} style={[{ color: theme.colors.foregroundMuted }, style]}>
      Merges on its own
    </Text>
  );
}

/** A text-only button for low-emphasis actions ("+ Add"). `icon` (a Lucide name) shows instead of the label. */
export function LinkButton({ theme, label, hint, icon, onPress, muted = false }: { theme: PluginTheme; label: string; hint?: string; icon?: string; onPress: () => void; muted?: boolean }) {
  const compact = useContext(Compact);
  const color = muted ? theme.colors.foregroundMuted : theme.colors.accent;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={hint ?? label} onPress={onPress} hitSlop={touchSlop(compact)} style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1, paddingVertical: SPACE.xs })}>
      {icon ? <Icon name={icon} size={14} color={color} /> : <Text style={{ color, fontSize: TYPE.row, fontWeight: WEIGHT.medium }}>{label}</Text>}
    </Pressable>
  );
}

/**
 * One tab of a row of tabs, which sits in a `tablist` (decision 78). `pill` (Write / Preview, Rendered / Diff) fills the selected tab;
 * `underline` (Definition / Latest report) sits on a bordered row and underlines it, larger when `big`.
 */
export function Tab({
  theme,
  label,
  selected,
  onPress,
  variant = "pill",
  big = false,
}: {
  theme: PluginTheme;
  label: string;
  selected: boolean;
  onPress: () => void;
  variant?: "pill" | "underline";
  big?: boolean;
}) {
  const { colors } = theme;
  const color = selected ? colors.foreground : colors.foregroundMuted;
  if (variant === "underline") {
    return (
      <Pressable
        accessibilityRole="tab"
        aria-selected={selected}
        onPress={onPress}
        style={{
          paddingHorizontal: SPACE.md,
          paddingVertical: big ? SPACE.md : SPACE.sm,
          borderBottomWidth: 2,
          borderBottomColor: selected ? colors.accent : "transparent",
          marginBottom: -1,
        }}
      >
        <Text style={{ color, fontWeight: WEIGHT.semibold, fontSize: big ? TYPE.body : TYPE.row }}>{label}</Text>
      </Pressable>
    );
  }
  return (
    <Pressable
      accessibilityRole="tab"
      aria-selected={selected}
      onPress={onPress}
      style={{ paddingHorizontal: SPACE.md, paddingVertical: SPACE.xs, borderRadius: 6, backgroundColor: selected ? colors.surface2 : "transparent" }}
    >
      <Text style={{ color, fontSize: TYPE.meta, fontWeight: WEIGHT.medium }}>{label}</Text>
    </Pressable>
  );
}

/** A switch with its label, for an option beside an action ("Skip Review", "Start the step's work when moving"). */
export function Toggle({ theme, label, checked, onChange, disabled = false, danger = false }: { theme: PluginTheme; label: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean; /** Red when on, for a setting in a danger zone. */ danger?: boolean }) {
  const compact = useContext(Compact);
  const { colors } = theme;
  const on = danger ? colors.statusDanger : colors.foreground;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      aria-checked={checked}
      disabled={disabled}
      onPress={() => onChange(!checked)}
      style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, minHeight: compact ? TOUCH_TARGET : 28, opacity: disabled ? 0.5 : 1 }}
    >
      {/* The track's border, in its own fill, is the knob's inset, so the knob just aligns to one end. */}
      <View style={{ width: 28, height: 16, borderRadius: 8, borderWidth: 2, borderColor: checked ? on : colors.surface2, backgroundColor: checked ? on : colors.surface2, alignItems: checked ? "flex-end" : "flex-start" }}>
        <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: checked ? colors.surface0 : colors.foregroundMuted }} />
      </View>
      <Text style={{ color: colors.foreground, fontSize: compact ? TYPE.body : TYPE.row }}>{label}</Text>
    </Pressable>
  );
}

/** A checkbox with a muted label, for the options beside an action ("Stop the running agent when moving"). */
export function Checkbox({ theme, label, checked, onChange }: { theme: PluginTheme; label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  const compact = useContext(Compact);
  return (
    <Pressable
      accessibilityRole="checkbox"
      aria-checked={checked}
      onPress={() => onChange(!checked)}
      style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, ...(compact ? { minHeight: TOUCH_TARGET } : null) }}
    >
      <Icon name={checked ? "SquareCheck" : "Square"} size={14} color={checked ? theme.colors.accent : theme.colors.foregroundMuted} />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: compact ? TYPE.body : TYPE.meta }}>{label}</Text>
    </Pressable>
  );
}

export type DropdownOption = { id: string | undefined; label: string; hint?: string };

/** A button showing the current choice that opens a menu of the choices (decision 78). */
export function Dropdown({
  theme,
  label,
  options,
  value,
  onChange,
  fullWidth = false,
  disabled = false,
}: {
  theme: PluginTheme;
  label: string;
  options: DropdownOption[];
  value: string | undefined;
  onChange: (id: string | undefined) => void;
  /** Spans its column, the choice on the left and the chevron on the right (the New session form, Send to). */
  fullWidth?: boolean;
  disabled?: boolean;
}) {
  const { colors } = theme;
  const compact = useContext(Compact);
  const web = hasDom();
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.id === value) ?? options[0];
  const button = useRef<View>(null);
  return (
    <View>
      <Pressable
        ref={button}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${current?.label ?? ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={disabled}
        disabled={disabled}
        onPress={() => setOpen(!open)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: SPACE.sm,
          backgroundColor: colors.surface2,
          borderRadius: 6,
          paddingHorizontal: SPACE.md,
          minHeight: compact ? TOUCH_TARGET : 32,
          opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
          ...(fullWidth ? { justifyContent: "space-between" as const } : null),
        })}
      >
        <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium }} numberOfLines={1}>
          {current?.label}
        </Text>
        <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <Menu theme={theme} label={label} anchor={button} onClose={() => setOpen(false)}>
          {options.map((o) => {
            const selected = o.id === value;
            return (
              <Pressable
                key={o.id ?? ""}
                // A pick-one menu is menuitemradio on the web; React Native's roles stop at menuitem.
                role={(web ? "menuitemradio" : "menuitem") as "menuitem"}
                accessibilityLabel={o.label}
                aria-checked={selected}
                onPress={() => {
                  onChange(o.id);
                  setOpen(false);
                }}
                style={({ pressed, hovered }: PressState) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: SPACE.sm,
                  paddingHorizontal: SPACE.md,
                  paddingVertical: SPACE.sm,
                  minHeight: compact ? TOUCH_TARGET : undefined,
                  backgroundColor: hovered ? colors.surface2 : "transparent",
                  opacity: pressed ? 0.7 : 1,
                })}
              >
                <View style={{ width: 14 }}>{selected ? <Icon name="Check" size={14} color={colors.accent} /> : null}</View>
                <Text style={{ color: colors.foreground, fontSize: TYPE.row, flex: 1, fontWeight: selected ? WEIGHT.semibold : WEIGHT.regular }}>{o.label}</Text>
                {o.hint ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>{o.hint}</Text> : null}
              </Pressable>
            );
          })}
        </Menu>
      ) : null}
    </View>
  );
}
