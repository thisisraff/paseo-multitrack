import { z } from "zod";
import { plainText } from "./plain-text.ts";

// Pending questions (CONTEXT.md): the questions an agent waits on you to answer, one by one, so each
// surface can show them up front and a reply can later refer to each by its number.

export const MAX_QUESTIONS = 10;

const OPTION_SHAPE = "an option is { label, description?, recommended? }, with `recommended: true` on the one you recommend";

export interface QuestionOption {
  label: string;
  description: string | null;
}

export interface Question {
  text: string;
  recommended: string | null;
  options: QuestionOption[];
  /** An interactive prompt's question that takes several of its options. */
  multiSelect?: boolean;
}

export const questionSchema: z.ZodType<Question> = z.object({
  text: z.string(),
  recommended: z.string().nullable(),
  options: z.array(z.object({ label: z.string(), description: z.string().nullable() })),
  multiSelect: z.boolean().optional(),
});

/** What a one-line surface shows: the first `max` questions' first lines as plain text, and how many more there are. */
export function questionSummary(questions: readonly Question[], max: number): { lines: string[]; more: number } {
  return {
    lines: questions.slice(0, max).map((q) => plainText(q.text).split("\n")[0]!),
    more: Math.max(0, questions.length - max),
  };
}

/**
 * Reads the report tool's `questions` argument. Nothing (or an empty list) means none; anything it
 * can't show is an error that tells the agent how to fix its call.
 */
export function readQuestions(raw: unknown): { questions: Question[] } | { error: string } {
  if (raw === undefined || raw === null) return { questions: [] };
  if (!Array.isArray(raw)) return { error: `questions must be a list of { text, recommended?, options? }; ${OPTION_SHAPE}.` };
  if (raw.length > MAX_QUESTIONS) return { error: `List at most ${MAX_QUESTIONS} questions. Put the rest in a later round.` };
  const questions: Question[] = [];
  for (const [i, q] of raw.entries()) {
    const text = unnumbered(trimmed(field(q, "text")));
    if (!text) return { error: `Question ${i + 1} has no text.` };
    const rawOptions = field(q, "options") ?? [];
    if (!Array.isArray(rawOptions)) return { error: `Question ${i + 1}: options must be a list; ${OPTION_SHAPE}.` };
    const options: QuestionOption[] = [];
    const flagged: string[] = [];
    for (const o of rawOptions) {
      if (typeof o !== "object" || o === null) return { error: `Question ${i + 1}: ${OPTION_SHAPE}.` };
      const label = trimmed(field(o, "label"));
      if (!label) return { error: `Question ${i + 1} has an option without a label.` };
      // The reply form answers with the label, so two alike couldn't be told apart.
      if (options.some((x) => x.label.toLowerCase() === label.toLowerCase())) return { error: `Question ${i + 1}: two options have the label “${label}”. Give each option its own label.` };
      options.push({ label, description: trimmed(field(o, "description")) });
      if (field(o, "recommended") === true) flagged.push(label);
    }
    if (flagged.length > 1) return { error: `Question ${i + 1}: mark only one option with \`recommended: true\`.` };
    let recommended = trimmed(field(q, "recommended"));
    // Free text beside options rarely matches a label, so the reply form showed it as an extra option.
    if (recommended && options.length) {
      return { error: `Question ${i + 1}: mark the recommended option with \`recommended: true\`; put your reasoning in its description.` };
    }
    // Stored as the flagged option's label, the shape the reply form and old reports already use.
    if (options.length) recommended = flagged[0] ?? null;
    questions.push({ text, recommended, options });
  }
  return { questions };
}

/**
 * Drops a number the agent put in front of a question ("1. …", "**1.** …"): every surface numbers the
 * list itself, so the agent's own number would show twice.
 */
export function unnumbered(text: string | null): string | null {
  return text && (text.replace(/^\*\*\d{1,2}[.)]\*\*\s+|^(\*\*)?\d{1,2}[.)]\s+/, "$1").trim() || null);
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
