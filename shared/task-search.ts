import { plainText } from "./plain-text.ts";
import type { TaskView } from "./rpc.ts";
import { parseTaskRef } from "./task-key.ts";

// Task search (DESIGN decision 42): the rule that decides which cards a query on the Tasks page
// shows. The board runs it as you type over its cards, which have no definition (decision 37), and
// the daemon runs it over whole tasks for `task.search`, so both sides match by the same rules.

/** A task as search reads it. Without a definition, only the title and key can match. */
export type SearchableTask = Pick<TaskView, "key" | "title"> & { description?: string };

/** What a board search shows. Null for a blank (or whitespace-only) query, which hides nothing. */
export function taskMatcher(query: string): ((task: SearchableTask) => boolean) | null {
  const number = refNumber(query);
  // As everywhere, the number names the task and the prefix is only shown, so BUG-44 finds FEAT-44 (decision 34).
  if (number !== null) return (task) => refNumber(task.key) === number;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  return (task) => {
    // The definition is read as the card's preview shows it, so a link's URL can't match.
    // The newlines keep a word from matching across the end of one field and the start of the next.
    const haystack = `${task.title}\n${task.key}\n${plainText(task.description ?? "")}`.toLowerCase();
    return words.every((w) => haystack.includes(w));
  };
}

/**
 * The task number a whole query refers to, in the forms agents accept (FEAT-44, feat-44, #44).
 * A bare number isn't one: "44" is searched as text, so it also finds FEAT-144 and tasks mentioning 44.
 */
function refNumber(text: string): number | null {
  if (/^\s*\d+\s*$/.test(text)) return null;
  const ref = parseTaskRef(text);
  return ref && "number" in ref ? ref.number : null;
}
