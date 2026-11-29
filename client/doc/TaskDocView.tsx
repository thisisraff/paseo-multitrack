import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { isTaskNotFound } from "../../shared/errors.ts";
import { timeAgo } from "../../shared/time.ts";
import type { Question } from "../../shared/questions.ts";
import type { TaskAgentView, TaskView } from "../../shared/rpc.ts";
import { useTaskDetail } from "../hooks.ts";
import type { DocTab } from "../host.ts";
import { Markdown, type DocFiles } from "../markdown/Markdown.tsx";
import type { Caps } from "../platform.ts";
import { Delivered } from "../Delivered.tsx";
import { QuestionList } from "../Questions.tsx";
import { SuggestedFollowUps } from "../Suggestions.tsx";
import { Meta } from "../task-sections.tsx";
import { ErrorText, RefreshError, SPACE, Tab, TYPE, WEIGHT } from "../ui.tsx";
import { DefinitionSection } from "./DefinitionSection.tsx";
import { OutputLines, outputLines, useFollowEnd, useScriptOutput } from "../ScriptStep.tsx";
import { scriptReport } from "../../shared/script-report.ts";

/** Reading width for the doc on wide screens. */
const DOC_MAX_WIDTH = 880;

/**
 * The task as a document, full size: title, the Definition (edit, history, attachments) and the
 * latest report. The doc screen's left side, or all of it on a compact layout (decision 24).
 */
export function TaskDocView({
  taskId,
  theme,
  caps,
  tab: initialTab = "definition",
  edit = false,
  seq = 0,
  onBack,
  onOpenTask,
  subView = false,
}: {
  taskId: string;
  theme: PluginTheme;
  caps: Caps;
  tab?: DocTab;
  edit?: boolean;
  /** Bumped per open request; a new one re-applies `tab`/`edit` unless a draft is being edited. */
  seq?: number;
  /** The Definition sub-view's back: its editor closed. The doc screen has none, Paseo's top row being its way back. */
  onBack?: () => void;
  /** Opens a linked task (the origin, a filed follow-up); without it they show as plain text. */
  onOpenTask?: (id: string) => void;
  /** The Task panel's Definition sub-view: `‹ KEY` back and the definition alone, without tabs or its own attachment list. */
  subView?: boolean;
}) {
  const { colors } = theme;
  const detail = useTaskDetail(taskId);
  const [tab, setTab] = useState<DocTab>(initialTab);
  const [editing, setEditing] = useState(edit);
  const [startEdit, setStartEdit] = useState(edit);
  const [sectionKey, setSectionKey] = useState(0);
  const [appliedSeq, setAppliedSeq] = useState(seq);
  const follow = useFollowEnd();
  // The doc's scroll handlers are attached only on the Output tab, so a scroll-up there would otherwise outlive a trip to another tab: coming back opens it at the end again.
  const followFromEnd = () => follow.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 0 }, layoutMeasurement: { height: 0 } } });
  if (seq !== appliedSeq) {
    setAppliedSeq(seq);
    // Never drop an in-progress draft: while editing, a new request leaves the view as it is.
    if (!editing) {
      if (initialTab === "output") followFromEnd();
      setTab(initialTab);
      setStartEdit(edit);
      setSectionKey((k) => k + 1);
    }
  }

  if (detail.isPending) return <Text style={{ color: colors.foregroundMuted, padding: SPACE.lg }}>Loading…</Text>;
  // A failed poll keeps the last data: the doc stays mounted so a draft survives it.
  if (detail.isError && (!detail.data || isTaskNotFound(detail.error))) return <View style={{ padding: SPACE.lg }}><ErrorText theme={theme} error={detail.error} /></View>;
  const stale = detail.isError ? <RefreshError theme={theme} error={detail.error} retrying={detail.isFetching} onRetry={() => void detail.refetch()} /> : null;
  const { task, agents, attachments, snapshot, suggestions } = detail.data;
  const report = latestReport(task, agents);
  const files: DocFiles = { owner: { kind: "task", id: task.id }, list: attachments, playVideo: caps.canPlayVideo };
  const scriptRun = task.deploy?.kind === "script" ? task.deploy : null;
  const shown = subView || (tab === "report" && !report) || (tab === "output" && !scriptRun) ? "definition" : tab;
  if (subView) {
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: SPACE.lg, paddingBottom: SPACE.xxxl, gap: SPACE.md }}>
        {stale}
        {/* The sub-view is the editor: its header's back is Cancel, and closing the editor (Save, Cancel) goes back to the page. */}
        <DefinitionSection
          task={task}
          files={attachments}
          theme={theme}
          caps={caps}
          attachments={false}
          subView={{ back: task.key }}
          startEditing
          onEditingChange={(now) => {
            if (editing && !now) onBack?.();
            setEditing(now);
          }}
        />
      </ScrollView>
    );
  }

  return (
    <ScrollView {...(shown === "output" ? follow : {})} testID="task-doc" style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: caps.compact ? SPACE.lg : SPACE.xxl, paddingBottom: SPACE.xxxl, alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: caps.compact ? undefined : DOC_MAX_WIDTH, gap: SPACE.lg }}>
        {stale}
        {editing ? null : (
          <View style={{ gap: SPACE.xs }}>
            <Text style={{ color: colors.foreground, fontSize: TYPE.page, fontWeight: WEIGHT.semibold, letterSpacing: -0.3 }}>{task.title}</Text>
            <Meta task={task} theme={theme} onOpenTask={onOpenTask} snapshot={snapshot} />
          </View>
        )}
        {editing ? null : <Delivered task={task} snapshot={snapshot} theme={theme} />}
        {(report || scriptRun) && !editing ? (
          <View role="tablist" style={{ flexDirection: "row", gap: SPACE.xs, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <Tab theme={theme} variant="underline" label="Definition" selected={shown === "definition"} onPress={() => setTab("definition")} big={caps.compact} />
            {report ? <Tab theme={theme} variant="underline" label="Latest report" selected={shown === "report"} onPress={() => setTab("report")} big={caps.compact} /> : null}
            {scriptRun ? <Tab theme={theme} variant="underline" label="Output" selected={shown === "output"} onPress={() => {
                if (shown !== "output") followFromEnd();
                setTab("output");
              }} big={caps.compact} /> : null}
          </View>
        ) : null}
        {shown === "definition" ? (
          <DefinitionSection key={sectionKey} task={task} files={attachments} theme={theme} caps={caps} startEditing={startEdit} onEditingChange={setEditing} />
        ) : shown === "output" ? (
          <ScriptOutputPage task={task} theme={theme} />
        ) : report ? (
          <View style={{ gap: SPACE.md }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: TYPE.meta }}>{report.label}</Text>
            {report.questions.length > 0 ? <QuestionList questions={report.questions} theme={theme} files={files} /> : null}
            <Markdown source={report.message} theme={theme} files={files} />
            <SuggestedFollowUps suggestions={suggestions} theme={theme} onOpenTask={onOpenTask} />
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

/**
 * A script step run's whole saved output, at the doc's reading width with long lines wrapped: the verdict
 * above it once the run has one, and the newest output while it runs (the doc follows its end).
 */
function ScriptOutputPage({ task, theme }: { task: TaskView; theme: PluginTheme }) {
  const { run, running, output } = useScriptOutput(task);
  if (!run) return null;
  const verdict = running ? `Running \`${run.command}\`` : run.exitCode !== null ? scriptReport(run.command, run.exitCode, null) : (run.reason ?? "");
  return (
    <View style={{ gap: SPACE.md }}>
      <Markdown source={verdict} theme={theme} />
      {output ? (
        <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 6, padding: SPACE.md }}>
          <OutputLines theme={theme} lines={outputLines(output)} cut={false} />
        </View>
      ) : null}
    </View>
  );
}

/** What the task's agents last reported: the ball's message and questions, else the newest outcome. */
export function latestReport(task: TaskView, agents: readonly TaskAgentView[]): { message: string; questions: Question[]; label: string } | null {
  const { ball } = task;
  if (ball.message?.trim() || ball.questions.length > 0) {
    return { message: ball.message ?? "", questions: ball.questions, label: `${ball.reason}${ball.since ? ` · ${timeAgo(ball.since)}` : ""}` };
  }
  const reported = [...agents].filter((a) => a.report?.message.trim() || a.report?.questions?.length).sort((a, b) => (b.reportAt ?? "").localeCompare(a.reportAt ?? ""))[0];
  if (!reported?.report) return null;
  const { kind, message, questions = [] } = reported.report;
  return { message, questions, label: `${reported.title ?? "Agent"} reported ${kind} · ${timeAgo(reported.reportAt ?? reported.stateAt)}` };
}
