import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Pressable, Text, TextInput, View } from "react-native";
import type { Question } from "../shared/questions.ts";
import { answerText, choicesFor, recommendedAnswers, type Answer } from "../shared/reply.ts";
import { taskAnswerQuestionsRpc, type TaskView } from "../shared/rpc.ts";
import { Markdown, type DocFiles } from "./markdown/Markdown.tsx";
import { replyDrafts, useReplyDraft } from "./reply-drafts.ts";
import { Docked } from "./dock.tsx";
import { Button, ErrorText, inputStyle, OptionRow, SPACE, TYPE, WEIGHT } from "./ui.tsx";

/** The pending questions, numbered and unfolded, each with its recommended answer and options. */
export function QuestionList({ questions, theme, files }: { questions: readonly Question[]; theme: PluginTheme; files?: DocFiles }) {
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.row };
  return (
    <View style={{ gap: SPACE.md }}>
      {questions.map((q, i) => (
        <Numbered key={i} n={i + 1} theme={theme}>
          <Markdown source={q.text} theme={theme} files={files} />
          {q.recommended ? <Text selectable style={muted}>{`Recommended: ${q.recommended}`}</Text> : null}
          {q.options.map((o, j) => (
            <Text key={j} selectable style={muted}>
              {o.description ? `${o.label} — ${o.description}` : o.label}
            </Text>
          ))}
        </Numbered>
      ))}
    </View>
  );
}

/**
 * The pending questions, each with its options as rows, "Other answer…" for your own text, and Send
 * reply: answers them from the tracker. `autoFocus` (Answer on the board) focuses the first
 * unanswered question.
 */
export function ReplyForm({
  task,
  theme,
  files,
  onChanged,
  autoFocus = false,
}: {
  task: TaskView;
  theme: PluginTheme;
  files?: DocFiles;
  onChanged: () => void;
  autoFocus?: boolean;
}) {
  const { questions } = task.ball;
  const answerQuestions = useRpc(taskAnswerQuestionsRpc);
  // The draft belongs to these exact questions: once they change, it's someone else's answers.
  const fingerprint = JSON.stringify([task.ball.replyTo, questions]);
  const answers = useReplyDraft(task.id, fingerprint) ?? questions.map(() => ({ choices: [], text: "" }));
  const setAnswers = (next: Answer[]) => replyDrafts.set(task.id, fingerprint, next);
  // Which questions show their text field; one with typed text always does.
  const [writing, setWriting] = useState<ReadonlySet<number>>(new Set());
  const sending = useMutation({
    mutationFn: () => answerQuestions({ id: task.id, questions: [...questions], answers }),
    onSuccess: () => {
      replyDrafts.clear(task.id);
      onChanged();
    },
    // The questions may have changed under the reply: the refresh shows what the agent waits on now.
    onError: () => onChanged(),
  });
  const set = (i: number, patch: Partial<Answer>) => setAnswers(answers.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  const disabled = sending.isPending;
  // Paseo answers a prompt as a whole, so it takes every answer at once; an outcome's reply can skip some.
  const answered = answers.filter((a) => answerText(a)).length;
  const incomplete = task.ball.replyTo === "prompt" && answered < questions.length;
  const firstOpen = answers.findIndex((a) => !answerText(a));
  const focusTarget = useRef<View & TextInput>(null);
  useEffect(() => {
    if (autoFocus) (focusTarget.current as { focus?: () => void } | null)?.focus?.();
    // Only as the form appears: focus mustn't jump while you answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.row };
  return (
    <View style={{ gap: SPACE.md }}>
      {questions.map((q, i) => {
        const answer = answers[i]!;
        const choices = choicesFor(q);
        const showField = choices.length === 0 || writing.has(i) || answer.text !== "";
        const focusHere = i === firstOpen ? focusTarget : undefined;
        return (
          <Numbered key={i} n={i + 1} theme={theme}>
            <Markdown source={q.text} theme={theme} files={files} />
            {choices.length ? (
              <View style={{ gap: SPACE.sm }}>
                {choices.map((c, j) => (
                  <View key={c.label}>
                    <OptionRow
                      theme={theme}
                      label={c.label}
                      description={q.options.find((o) => o.label === c.label)?.description}
                      recommended={c.recommended}
                      selected={answer.choices.includes(c.label)}
                      multi={q.multiSelect === true}
                      disabled={disabled}
                      focusRef={j === 0 ? focusHere : undefined}
                      onPress={() => set(i, { choices: toggled(answer.choices, c.label, q.multiSelect === true) })}
                    />
                  </View>
                ))}
                {showField ? null : (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Type another answer to question ${i + 1}`}
                    disabled={disabled}
                    onPress={() => setWriting(new Set(writing).add(i))}
                    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: SPACE.md, paddingHorizontal: SPACE.md, paddingVertical: SPACE.sm, opacity: pressed ? 0.7 : 1 })}
                  >
                    <Icon name="CircleDashed" size={14} color={theme.colors.foregroundMuted} />
                    <Text style={muted}>Other answer…</Text>
                  </Pressable>
                )}
              </View>
            ) : null}
            {showField ? (
              <TextInput
                ref={choices.length ? undefined : focusHere}
                accessibilityLabel={`Other answer to question ${i + 1}`}
                placeholder={choices.length ? "Other answer" : "Your answer"}
                placeholderTextColor={theme.colors.foregroundMuted}
                value={answer.text}
                editable={!disabled}
                onChangeText={(text) => set(i, { text })}
                style={inputStyle(theme)}
              />
            ) : null}
          </Numbered>
        );
      })}
      <View style={{ gap: SPACE.sm, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: SPACE.md }}>
        <Text style={muted}>
          {answered} of {questions.length} answered
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: SPACE.md }}>
          {incomplete ? <Text style={[muted, { flex: 1 }]}>Answer every question to send.</Text> : null}
          {questions.some((q) => q.recommended) ? (
            <Button theme={theme} kind="quiet" label="Use recommended" hint="Use the recommended answers" onPress={() => !disabled && setAnswers(recommendedAnswers(questions, answers))} />
          ) : null}
        </View>
        <Docked>
          <Button theme={theme} kind="primary" fullWidth label="Send reply" hint="Send reply" pending={disabled ? "Sending…" : undefined} disabled={!answered || incomplete} onPress={() => sending.mutate()} />
        </Docked>
      </View>
      <ErrorText theme={theme} error={sending.error} />
    </View>
  );
}

/** A choice tapped: picked, or unpicked if it was. A single-choice question keeps only the newest pick. */
function toggled(choices: readonly string[], label: string, multiSelect: boolean): string[] {
  if (choices.includes(label)) return choices.filter((c) => c !== label);
  return multiSelect ? [...choices, label] : [label];
}

function Numbered({ n, theme, children }: { n: number; theme: PluginTheme; children: React.ReactNode }) {
  return (
    <View style={{ flexDirection: "row", gap: SPACE.sm }}>
      <Text style={{ color: theme.colors.foreground, fontSize: TYPE.body, lineHeight: 21, fontWeight: WEIGHT.semibold }}>{`${n}.`}</Text>
      <View style={{ flex: 1, gap: SPACE.xs }}>{children}</View>
    </View>
  );
}
