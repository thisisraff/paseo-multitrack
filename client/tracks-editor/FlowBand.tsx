import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { type DraftStep, type TrackDraft } from "../../shared/track-draft.ts";
import { doneSummary, flowCard, trackArcs, type FlowCard } from "../../shared/track-flow.ts";
import { BACKLOG, DONE } from "../../shared/tracks.ts";
import { LinkButton, SPACE, TYPE, WEIGHT } from "../ui.tsx";

const CARD_WIDTH = 160;
const GAP = 32;
const STEP = CARD_WIDTH + GAP;
const ARC_ROW = 30;

/**
 * The flow band (CONTEXT.md): Backlog, a card per step and Done, left to right, with the routes as
 * arcs under the row, built from bordered Views (no SVG). A "+" on each arrow adds a step there;
 * ← → and Remove sit under the selected card, and under a card you hover or focus. Backlog can't be
 * selected; Done can, for its actions. The band scrolls sideways and keeps the selected card in view.
 */
export function FlowBand({
  theme,
  draft,
  selected,
  onSelect,
  problemSteps,
  readOnly,
  onAdd,
  onMove,
  onRemove,
}: {
  theme: PluginTheme;
  draft: TrackDraft;
  selected: string;
  onSelect: (stepId: string) => void;
  /** Steps with an error get a red "!". */
  problemSteps: ReadonlySet<string>;
  readOnly: boolean;
  /** "+" after `index` working steps (0: after Backlog), measured by `anchor` to open its form under it. */
  onAdd: (index: number, anchor: View | null) => void;
  onMove: (stepId: string, delta: -1 | 1) => void;
  onRemove: (stepId: string) => void;
}) {
  const { colors } = theme;
  const board: DraftStep[] = [{ ...BACKLOG }, ...draft.steps, { ...DONE }];
  const rows = arcRows(trackArcs(draft.steps));
  const [active, setActive] = useState<string | null>(null);
  // A blur waits a tick, so focus moving from a card to its own ← → or Remove keeps them shown.
  const blur = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enter = (id: string) => {
    if (blur.current) clearTimeout(blur.current);
    setActive(id);
  };
  const leave = () => {
    if (blur.current) clearTimeout(blur.current);
    blur.current = setTimeout(() => setActive(null), 0);
  };
  useEffect(() => () => void (blur.current && clearTimeout(blur.current)), []);
  const scroll = useRef<ScrollView>(null);
  const plusRefs = useRef<(View | null)[]>([]);
  const index = board.findIndex((c) => c.id === selected);
  useEffect(() => {
    if (index >= 0) scroll.current?.scrollTo({ x: Math.max(0, index * STEP - GAP), animated: true });
  }, [index]);
  const kindColor = (card: FlowCard) => (card.kind === "agent" ? colors.accent : card.kind === "script" ? colors.statusWarning : colors.foregroundMuted);
  return (
    <ScrollView ref={scroll} horizontal contentContainerStyle={{ padding: SPACE.lg }}>
      <View>
        <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
          {board.map((step, i) => {
            const fixed = step.id === BACKLOG.id || step.id === DONE.id;
            const isSelected = step.id === selected;
            const card = fixed ? null : flowCard(step);
            const problem = problemSteps.has(step.id);
            const at = i - 1;
            const controls = !fixed && !readOnly && (isSelected || active === step.id);
            const focusProps = fixed ? {} : { onFocus: () => enter(step.id), onBlur: leave };
            return (
              <View key={step.id} style={{ flexDirection: "row" }}>
                <Pressable
                  focusable={false}
                  accessible={false}
                  onHoverIn={fixed ? undefined : () => enter(step.id)}
                  onHoverOut={fixed ? undefined : leave}
                  style={{ width: CARD_WIDTH, gap: SPACE.xs }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Step ${step.name}`}
                    aria-current={isSelected}
                    disabled={step.id === BACKLOG.id}
                    onPress={() => onSelect(step.id)}
                    {...focusProps}
                    style={{
                      minHeight: 72,
                      padding: SPACE.md,
                      gap: SPACE.xs,
                      borderRadius: 10,
                      borderWidth: isSelected ? 2 : 1,
                      borderStyle: card?.optional ? "dashed" : "solid",
                      borderColor: isSelected ? colors.accent : colors.border,
                      backgroundColor: fixed ? colors.surface0 : colors.surface1,
                      opacity: step.id === BACKLOG.id ? 0.7 : 1,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
                      {card ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: kindColor(card) }} /> : null}
                      <Text style={{ flex: 1, color: colors.foreground, fontWeight: WEIGHT.semibold, fontSize: TYPE.row }} numberOfLines={1}>
                        {step.name}
                      </Text>
                      {problem ? (
                        <Text accessibilityLabel="Has problems" style={{ color: colors.statusDanger, fontWeight: WEIGHT.semibold, fontSize: TYPE.row }}>
                          !
                        </Text>
                      ) : null}
                    </View>
                    {card ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.xs }}>
                        <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: TYPE.small }} numberOfLines={1}>
                          {card.movesOn}
                        </Text>
                        {card.hooks ? (
                          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, paddingHorizontal: SPACE.xs, borderRadius: 4, borderWidth: 1, borderColor: colors.border }}>
                            {card.hooks === 1 ? "1 hook" : `${card.hooks} hooks`}
                          </Text>
                        ) : null}
                      </View>
                    ) : step.id === DONE.id ? (
                      <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small }} numberOfLines={1}>
                        {doneSummary(draft)}
                      </Text>
                    ) : null}
                  </Pressable>
                  {controls ? (
                    <View style={{ flexDirection: "row", justifyContent: "center", gap: SPACE.md }}>
                      {at > 0 ? (
                        <Focusable onFocus={() => enter(step.id)} onBlur={leave}>
                          <LinkButton theme={theme} label="←" hint={`Move ${step.name} left`} onPress={() => onMove(step.id, -1)} />
                        </Focusable>
                      ) : null}
                      {at < draft.steps.length - 1 ? (
                        <Focusable onFocus={() => enter(step.id)} onBlur={leave}>
                          <LinkButton theme={theme} label="→" hint={`Move ${step.name} right`} onPress={() => onMove(step.id, 1)} />
                        </Focusable>
                      ) : null}
                      <Focusable onFocus={() => enter(step.id)} onBlur={leave}>
                        <LinkButton theme={theme} label="Remove" hint={`Remove ${step.name}`} onPress={() => onRemove(step.id)} />
                      </Focusable>
                    </View>
                  ) : null}
                </Pressable>
                {i < board.length - 1 ? (
                  <View ref={(v) => void (plusRefs.current[i] = v)} style={{ width: GAP, alignItems: "center", paddingTop: SPACE.xl }}>
                    {readOnly ? (
                      <Text style={{ color: colors.foregroundMuted }}>→</Text>
                    ) : (
                      <LinkButton theme={theme} label="+" hint={`Add a step after ${step.name}`} onPress={() => onAdd(i, plusRefs.current[i] ?? null)} />
                    )}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
        {rows.map((row, r) => (
          <View key={r} style={{ height: ARC_ROW, marginTop: r === 0 ? SPACE.md : 0 }}>
            {row.map((arc) => {
              const left = Math.min(arc.from, arc.to) * STEP + CARD_WIDTH / 2;
              const width = Math.max(Math.abs(arc.from - arc.to) * STEP, 12);
              const mine = arc.fromId === selected || arc.toId === selected;
              const tone = mine ? colors.accent : colors.foregroundMuted;
              return (
                <View key={arc.label} style={{ position: "absolute", left, width, top: 0, height: ARC_ROW, opacity: mine ? 1 : 0.6 }}>
                  <View
                    style={{
                      height: 10,
                      borderLeftWidth: mine ? 2 : 1,
                      borderRightWidth: mine ? 2 : 1,
                      borderBottomWidth: mine ? 2 : 1,
                      borderStyle: arc.kind === "sent-back" ? "dashed" : "solid",
                      borderColor: tone,
                      borderBottomLeftRadius: 6,
                      borderBottomRightRadius: 6,
                    }}
                  />
                  <Text style={{ color: tone, fontSize: TYPE.small, textAlign: "center" }} numberOfLines={1}>
                    {arc.label}
                  </Text>
                </View>
              );
            })}
          </View>
        ))}
        {rows.length ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.small, marginTop: SPACE.sm }}>
            ╌ sent back · ─ skips ahead · the selected step's arcs are highlighted
          </Text>
        ) : null}
      </View>
    </ScrollView>
  );
}

/** Catches focus and blur for a control under a card, so the card's controls stay while one has focus. */
function Focusable({ onFocus, onBlur, children }: { onFocus: () => void; onBlur: () => void; children: ReactNode }) {
  return <View {...({ onFocus, onBlur } as object)}>{children}</View>;
}

/** Greedy rows: each arc goes in the first row where it overlaps nothing. */
function arcRows<A extends { from: number; to: number }>(arcs: readonly A[]): A[][] {
  const rows: A[][] = [];
  for (const arc of arcs) {
    const lo = Math.min(arc.from, arc.to);
    const hi = Math.max(arc.from, arc.to);
    const row = rows.find((r) => r.every((o) => hi < Math.min(o.from, o.to) || lo > Math.max(o.from, o.to)));
    if (row) row.push(arc);
    else rows.push([arc]);
  }
  return rows;
}
