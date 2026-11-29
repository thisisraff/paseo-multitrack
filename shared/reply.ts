import type { Question } from "./questions.ts";

// A reply to an agent's pending questions (CONTEXT.md): each answer is the chosen options, your own
// text, or both. Every rule about how a reply reads lives here, for the form and the server alike.

export interface Answer {
  /** The labels of the chosen choices: at most one, unless the question allows several. */
  choices: string[];
  text: string;
}

export interface Choice {
  label: string;
  recommended: boolean;
}

/**
 * What a question offers to pick: its options, with the one its recommendation names marked. A
 * recommendation that names no option is a choice of its own, first: only reports stored before the
 * report tool took the recommendation as an option's flag have one.
 */
export function choicesFor(q: Question): Choice[] {
  const labels = q.options.map((o) => o.label);
  const recommended = q.recommended && recommendedLabel(q.recommended, labels);
  const choices = labels.map((label) => ({ label, recommended: label === recommended }));
  return q.recommended && !recommended ? [{ label: q.recommended, recommended: true }, ...choices] : choices;
}

/**
 * The option a recommendation names: equal to it, else its start followed by a separator ("B: simpler",
 * "B, simpler"). New reports store the flagged option's label exactly; the rest is for older ones.
 */
function recommendedLabel(recommendation: string, labels: readonly string[]): string | undefined {
  const text = recommendation.trim().toLowerCase();
  return (
    labels.find((l) => l.trim().toLowerCase() === text) ??
    labels.find((l) => {
      const label = l.trim().toLowerCase();
      return text.startsWith(label) && /^[\s:—.,(-]/.test(text.slice(label.length));
    })
  );
}

/** "Accept all recommended": the recommended choice on every question that has one, typed text kept. */
export function recommendedAnswers(questions: readonly Question[], current: readonly Answer[]): Answer[] {
  return questions.map((q, i) => {
    const answer = current[i] ?? { choices: [], text: "" };
    const recommended = choicesFor(q).find((c) => c.recommended);
    return recommended ? { ...answer, choices: [recommended.label] } : answer;
  });
}

/** An answer as one line of text: the labels, the text, or "labels: text". Null when unanswered. */
export function answerText({ choices, text }: Answer): string | null {
  const labels = choices.join(", ");
  const own = text.trim();
  if (labels && own) return `${labels}: ${own}`;
  return labels || own || null;
}

/** The message to an agent's session that answers its outcome's questions, by number. Null when nothing is answered. */
export function replyMessage(answers: readonly Answer[]): string | null {
  const lines = answers.flatMap((a, i) => {
    const text = answerText(a);
    return text ? [`${i + 1}. ${text}`] : [];
  });
  return lines.length ? ["Answers to your questions:", ...lines].join("\n") : null;
}

/** The answers to an interactive prompt, keyed by each question's header, as Paseo's prompt response takes them. */
export function promptAnswers(headers: readonly string[], answers: readonly Answer[]): { answers: Record<string, string> } | { error: string } {
  const texts = headers.map((_, i) => answers[i] && answerText(answers[i]));
  if (texts.some((t) => !t)) return { error: "Answer every question: the prompt takes them all at once." };
  return { answers: Object.fromEntries(headers.map((h, i) => [h, texts[i]!])) };
}
