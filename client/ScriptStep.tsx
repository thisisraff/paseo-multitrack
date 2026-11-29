import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { ScrollView, Text, View } from "react-native";
import { deployStopRpc, scriptOutputRpc, taskStartSessionRpc, type TaskView } from "../shared/rpc.ts";
import { stepLabel } from "../shared/tracks.ts";
import { Docked } from "./dock.tsx";
import { queryKeys } from "./hooks.ts";
import { MONO } from "./markdown/Markdown.tsx";
import { useTracks } from "./tracks.ts";
import { Button, ErrorText, QuietLink, SPACE, TYPE } from "./ui.tsx";

/** How often the page reads a running command's output. */
const OUTPUT_POLL_MS = 2000;
/** The output box's height in lines: Stop and Retry stay in view under it. */
const BOX_LINES = 7;
const LINE_HEIGHT = 18;

/** A task's script step run, and its output: polled while it runs (only the tail the page shows), else its saved tail. */
export function useScriptOutput(task: TaskView) {
  const run = task.deploy?.kind === "script" ? task.deploy : null;
  const running = run?.state === "running";
  const read = useRpc(scriptOutputRpc);
  // Polled only while it runs and a page showing it is open.
  const live = useQuery({ queryKey: queryKeys.scriptOutput(task.id), queryFn: () => read({ id: task.id }), enabled: running, refetchInterval: running && OUTPUT_POLL_MS });
  return { run, running, output: (running ? live.data?.output : run?.outputTail) ?? null };
}

/**
 * A ScrollView's props that keep it at the end as output grows, starting there, but only while the
 * reader is at the end, so a poll doesn't pull them back down.
 */
export function useFollowEnd() {
  const scroll = useRef<ScrollView>(null);
  const atEnd = useRef(true);
  return {
    ref: scroll,
    scrollEventThrottle: 100,
    onScroll: ({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }: { nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } } }) => {
      atEnd.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - LINE_HEIGHT;
    },
    onContentSizeChange: () => {
      if (atEnd.current) scroll.current?.scrollToEnd({ animated: false });
    },
  };
}

/** Output lines in the mono face: cut at the width in the panel's box, wrapped on the full page where there's room to read them. */
export function OutputLines({ theme, lines, cut }: { theme: PluginTheme; lines: readonly string[]; cut: boolean }) {
  const style = { fontFamily: MONO, fontSize: TYPE.meta, lineHeight: LINE_HEIGHT, color: theme.colors.foregroundMuted };
  return (
    <>
      {lines.map((text, i) => (
        <Text key={i} selectable numberOfLines={cut ? 1 : undefined} style={style}>
          {text || " "}
        </Text>
      ))}
    </>
  );
}

/** The output as lines, trailing blank lines dropped. */
export function outputLines(output: string): string[] {
  return output.replace(/\s+$/, "").split("\n");
}

/**
 * A script step's own run (FEAT-390): while it runs, its output as it grows and Stop (a failed run);
 * otherwise its output's last lines and Run (Retry once it has run), which runs the command again,
 * not the step's hooks. `onShowMore` opens the whole output on the task's full page.
 */
export function ScriptStep({ task, theme, onChanged, onShowMore }: { task: TaskView; theme: PluginTheme; onChanged: () => void; onShowMore?: () => void }) {
  const name = stepLabel(useTracks().find(task.trackId), task.stepId);
  const { run, running, output } = useScriptOutput(task);
  const stop = useRpc(deployStopRpc);
  const start = useRpc(taskStartSessionRpc);
  const stopping = useMutation({ mutationFn: () => stop({ id: task.id }), onSuccess: onChanged });
  const starting = useMutation({ mutationFn: () => start({ id: task.id }), onSuccess: onChanged });
  return (
    <View style={{ gap: SPACE.sm }}>
      {output ? <OutputBox theme={theme} output={output} onShowMore={onShowMore} /> : null}
      <Docked>
        <View style={{ gap: SPACE.xs }}>
          {running ? (
            <Button theme={theme} fullWidth label="Stop" pending={stopping.isPending ? "Stopping…" : undefined} onPress={() => stopping.mutate()} />
          ) : (
            <Button theme={theme} kind="primary" fullWidth label={run ? "Retry" : `Run ${name}`} pending={starting.isPending ? "Starting…" : undefined} onPress={() => starting.mutate()} />
          )}
          <ErrorText theme={theme} error={stopping.error ?? starting.error} />
        </View>
      </Docked>
    </View>
  );
}

/**
 * The run's output in the panel: its last BOX_LINES lines, each cut at the box's width rather than wrapped (a
 * suite's 1,500-character line would otherwise fill the page), so the buttons under it never move.
 */
function OutputBox({ theme, output, onShowMore }: { theme: PluginTheme; output: string; onShowMore?: () => void }) {
  const lines = outputLines(output);
  const cut = lines.length > BOX_LINES;
  const follow = useFollowEnd();
  return (
    <View style={{ gap: SPACE.xs, alignItems: "flex-start" }}>
      <ScrollView
        {...follow}
        style={{ alignSelf: "stretch", maxHeight: (BOX_LINES + 1) * LINE_HEIGHT + 2 * SPACE.sm, backgroundColor: theme.colors.surface1, borderRadius: 6 }}
        contentContainerStyle={{ padding: SPACE.sm }}
      >
        {/* No count: the saved tail is capped, so the number of hidden lines could be wrong. */}
        {cut ? <Text style={{ fontFamily: MONO, fontSize: TYPE.meta, lineHeight: LINE_HEIGHT, color: theme.colors.foregroundMuted, opacity: 0.6 }}>…prior output truncated…</Text> : null}
        <OutputLines theme={theme} lines={lines.slice(-BOX_LINES)} cut />
      </ScrollView>
      {onShowMore && cut ? <QuietLink theme={theme} label="Show more" hint="Show the whole saved output" onPress={onShowMore} /> : null}
    </View>
  );
}
