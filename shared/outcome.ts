import { OUTCOME_KINDS, type Outcome, type OutcomeKind } from "./ball.ts";

// Tolerates markdown-escaped brackets (\[\[outcome: done\]\]), which some renderers produce.
const MARKER = /\\?\[\\?\[\s*outcome\s*:\s*([a-z]+)\s*\\?\]\\?\]/gi;

/**
 * Fallback for agents that can't call the report_outcome tool: the last `[[outcome: kind]]`
 * marker in their final message. The message is the text after the marker, or before it
 * when nothing follows.
 */
export function parseOutcomeMarker(text: string | null): Outcome | null {
  if (!text) return null;
  const matches = [...text.matchAll(MARKER)];
  const last = matches.at(-1);
  if (!last) return null;
  const kind = last[1]!.toLowerCase() as OutcomeKind;
  if (!OUTCOME_KINDS.includes(kind)) return null;
  const after = text.slice(last.index! + last[0].length).trim();
  const before = text.slice(0, last.index).trim();
  return { kind, message: after || before };
}

export const OUTCOME_INSTRUCTIONS = `

---
This session is one step of a tracked task. When you stop, report how the step went with the \`report_outcome\` tool (multitrack MCP server):
- \`done\`: the step is complete. Put the complete result in the message (for a plan, the whole plan): the next step sees only this message and the task card.
- \`question\`: you need the developer's input. List each question in \`questions\`, with the options if there are any and your recommended answer (with options, mark the recommended one with \`recommended: true\` and put your reasoning in its description; don't number them: Multitrack does), and keep them out of the message: the message is only the intro and context. Then, in your last message in the session, write the same questions, numbered in the same order, with the same wording, recommended answers and options, so the developer finds them in both places.
- \`blocked\`: you can't continue. Say why.
- \`issues\`: you found blockers that must be fixed. List them.
Don't end your turn while work you started (background commands, subagents) is still running: wait for it within the turn. Ending a turn without a report hands the task to the developer.
You can keep the task card current with the \`update_task\` tool. A description edit names the definition version you wrote on top of (from \`get_task\`, or the line under the definition in this prompt); if the card changed since, read it again and merge your change in.
Don't file new tasks: a \`create_task\` call from this session, or from a subagent you start, becomes a suggested follow-up on this task, without \`start\` or \`pr\`. List work outside this task's scope as \`suggestions\` in \`report_outcome\` instead (a title, a description that stands on its own, optionally a track); zero is fine. After you report, read the reply: if it asks about your suggestions, act on it before ending your turn. Only if you end with the \`[[outcome:]]\` marker, list them under "Suggested follow-up tasks" in the message.
If those tools aren't available, end your final message with a line \`[[outcome: <kind>]]\` followed by the message, with nothing after it.`;

/**
 * The footer of every session prompt: the outcome instructions, then where this session's outcomes
 * send the task. A hook's report never moves it: `next` is what its done lets go ahead ("Build's own
 * work start", "Archive the workspace start").
 */
export function outcomeInstructions(footer: { routes: string } | { hook: { next: string } }): string {
  const where =
    "hook" in footer
      ? `done lets ${footer.hook.next}; issues, question or blocked stop the task here for the developer. Your report never moves the task.`
      : `${footer.routes}.`;
  return `${OUTCOME_INSTRUCTIONS}\nWhere each outcome sends the task: ${where}`;
}
