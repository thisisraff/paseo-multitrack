import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { TrackProblem } from "../../shared/track-schema.ts";
import { Menu, MenuItem } from "../popover.tsx";
import { Chip, inputStyle, SPACE, TYPE, WEIGHT } from "../ui.tsx";

/** A labelled row of the editor's forms, with the problems that belong to it underneath. */
export function Field({ theme, label, problems = [], children }: { theme: PluginTheme; label: string; problems?: readonly TrackProblem[]; children: ReactNode }) {
  return (
    <View style={{ gap: SPACE.xs }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta }}>{label}</Text>
      {children}
      <Problems theme={theme} problems={problems} />
    </View>
  );
}

export function Problems({ theme, problems }: { theme: PluginTheme; problems: readonly TrackProblem[] }) {
  if (problems.length === 0) return null;
  return (
    <View style={{ gap: SPACE.xs }}>
      {problems.map((p, i) =>
        p.severity === "warning" ? (
          <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
            <Icon name="TriangleAlert" size={12} color={theme.colors.statusWarning} />
            <Text style={{ color: theme.colors.statusWarning, fontSize: TYPE.meta, flexShrink: 1 }}>
              {p.inherited ? "In the inherited prompt: " : ""}
              {p.message}
            </Text>
          </View>
        ) : (
          <Text key={i} style={{ color: theme.colors.statusDanger, fontSize: TYPE.meta }}>
            {p.message}
          </Text>
        ),
      )}
    </View>
  );
}

/** Inserts text at a field's cursor; `select` is the part of it to leave selected, else the cursor goes after it. */
export type InsertText = (text: string, select?: readonly [number, number]) => void;

export function TextField({
  theme,
  label,
  value,
  onChange,
  disabled,
  placeholder,
  insertRef,
}: {
  theme: PluginTheme;
  label: string;
  value: string;
  onChange: (text: string) => void;
  disabled?: boolean;
  placeholder?: string;
  /** Set to a function that inserts at the cursor, for placeholder chips. */
  insertRef?: MutableRefObject<InsertText | null>;
}) {
  const input = useRef<TextInput | null>(null);
  const cursor = useRef<{ start: number; end: number } | null>(null);
  // Set only right after an insert, so the field shows that selection; typing hands the cursor back.
  const [selection, setSelection] = useState<{ start: number; end: number } | undefined>(undefined);
  if (insertRef)
    insertRef.current = (text, part) => {
      const at = cursor.current ?? { start: value.length, end: value.length };
      onChange(value.slice(0, at.start) + text + value.slice(at.end));
      const [from, to] = part ?? [text.length, text.length];
      setSelection({ start: at.start + from, end: at.start + to });
      input.current?.focus();
    };
  return (
    <TextInput
      ref={input}
      accessibilityLabel={label}
      value={value}
      editable={!disabled}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      selection={selection}
      onSelectionChange={(e) => {
        cursor.current = e.nativeEvent.selection;
      }}
      onChangeText={(text) => {
        setSelection(undefined);
        onChange(text);
      }}
      style={[inputStyle(theme), { fontSize: TYPE.row, opacity: disabled ? 0.6 : 1 }]}
    />
  );
}

/** One choice out of a few, as chips. Options with a description stack one per row, the description muted beside the chip. */
export function Choice<T extends string>({ theme, options, value, onChange, disabled }: { theme: PluginTheme; options: readonly { value: T; label: string; description?: string }[]; value: T; onChange: (value: T) => void; disabled?: boolean }) {
  const described = options.some((o) => o.description);
  return (
    <View accessibilityRole="radiogroup" style={{ flexDirection: described ? "column" : "row", flexWrap: "wrap", gap: SPACE.sm, opacity: disabled ? 0.6 : 1 }}>
      {options.map((o) => {
        const chip = <Chip key={o.value} theme={theme} radio label={o.label} selected={o.value === value} disabled={disabled} onPress={() => onChange(o.value)} />;
        return described ? (
          <View key={o.value} style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm }}>
            {chip}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.meta, flexShrink: 1 }}>{o.description}</Text>
          </View>
        ) : (
          chip
        );
      })}
    </View>
  );
}

/**
 * A "label › value" row of the parameters panel (CONTEXT.md). Pressing it opens a menu of `options` in place;
 * without options it only shows its value.
 */
export function PropertyRow<T extends string>({
  theme,
  label,
  value,
  options,
  onChange,
  disabled,
  problems = [],
  meaning,
}: {
  theme: PluginTheme;
  label: string;
  /** What the row's label means, under it ("needs your answer"). */
  meaning?: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  disabled?: boolean;
  problems?: readonly TrackProblem[];
}) {
  const { colors } = theme;
  const anchor = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const shown = options.find((o) => o.value === value)?.label ?? value;
  const error = problems.some((p) => p.severity === "error");
  return (
    <View style={{ gap: SPACE.xs }}>
      <Pressable
        ref={anchor}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${shown}`}
        aria-haspopup="menu"
        disabled={disabled}
        onPress={() => setOpen(true)}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.sm, paddingVertical: SPACE.xs, opacity: pressed ? 0.6 : 1 })}
      >
        <View style={{ width: 110 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{label}</Text>
          {meaning ? <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>{meaning}</Text> : null}
        </View>
        <Text style={{ flex: 1, color: error ? colors.statusDanger : colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.medium }} numberOfLines={1}>
          {shown}
        </Text>
        {disabled ? null : <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />}
      </Pressable>
      <Problems theme={theme} problems={problems} />
      {open ? (
        <Menu theme={theme} label={label} anchor={anchor} onClose={() => setOpen(false)}>
          {options.map((o) => (
            <MenuItem
              key={o.value}
              theme={theme}
              label={o.label}
              checked={o.value === value}
              onPress={() => {
                setOpen(false);
                if (o.value !== value) onChange(o.value);
              }}
            />
          ))}
        </Menu>
      ) : null}
    </View>
  );
}

/**
 * One setting as a boxed button with its label over its value, which opens a menu of `options`. An empty `value`
 * means not set here: it shows what applies instead (`inherited`, else the first option) in the muted colour.
 */
export function Select({
  theme,
  label,
  hint,
  value,
  inherited,
  options,
  onChange,
  disabled,
}: {
  theme: PluginTheme;
  label: string;
  /** The accessible name when the label alone is ambiguous ("Review model"). */
  hint?: string;
  value: string;
  inherited?: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const { colors } = theme;
  const anchor = useRef<View>(null);
  const [open, setOpen] = useState(false);
  const text = (v: string) => options.find((o) => o.value === v)?.label ?? v;
  const shown = value ? text(value) : inherited ? text(inherited) : (options[0]?.label ?? "");
  return (
    <>
      <Pressable
        ref={anchor}
        accessibilityRole="button"
        accessibilityLabel={`${hint ?? label}: ${shown}`}
        aria-haspopup="menu"
        aria-disabled={disabled}
        disabled={disabled}
        onPress={() => setOpen(true)}
        style={({ pressed }) => ({
          // Two to a row: four don't fit the task pane without cutting their values short.
          flexGrow: 1,
          flexBasis: "40%",
          minWidth: 0,
          flexDirection: "row",
          alignItems: "flex-end",
          gap: SPACE.xs,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 8,
          backgroundColor: colors.surface0,
          paddingHorizontal: SPACE.md,
          paddingVertical: SPACE.sm,
          opacity: pressed || disabled ? 0.6 : 1,
        })}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }}>{label}</Text>
          <Text style={{ color: value ? colors.foreground : colors.foregroundMuted, fontSize: TYPE.row, fontWeight: value ? WEIGHT.medium : WEIGHT.regular }} numberOfLines={1}>
            {shown}
          </Text>
        </View>
        {disabled ? null : <Icon name="ChevronDown" size={12} color={colors.foregroundMuted} />}
      </Pressable>
      {open ? (
        <Menu theme={theme} label={hint ?? label} anchor={anchor} onClose={() => setOpen(false)}>
          {options.map((o) => (
            <MenuItem
              key={o.value}
              theme={theme}
              label={o.label}
              checked={o.value === value}
              onPress={() => {
                setOpen(false);
                if (o.value !== value) onChange(o.value);
              }}
            />
          ))}
        </Menu>
      ) : null}
    </>
  );
}

/** A heading over a group of the parameters panel's rows. */
export function GroupTitle({ theme, title }: { theme: PluginTheme; title: string }) {
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.small, fontWeight: WEIGHT.semibold, textTransform: "uppercase", letterSpacing: 0.5, marginTop: SPACE.sm }}>{title}</Text>;
}
