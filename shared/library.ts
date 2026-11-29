import { missingValue } from "./qa.ts";

// Library prompts (CONTEXT.md): `{prompts.<name>}` places a named prompt's text, and that text may
// name others. One function expands them, so a start, the placeholder checks and the editor agree.

/** How many expansions a reference may take from the step's own text: step → prompt → prompt → prompt. */
export const MAX_PROMPT_DEPTH = 3;

const REFERENCE = /\{prompts\.([a-z][a-z0-9-]*)\}/g;

/**
 * `text` with each `{prompts.<name>}` replaced by `prompts[name]`, recursively. A name the map lacks is
 * `missing` and reads "(this project defines no <name> prompt …)". A loop, or a reference past
 * `MAX_PROMPT_DEPTH`, stays as written and is a problem: such a step won't start. `keepMissing` leaves a
 * missing name as written too: the editor's preview without a task has no project to say it lacks one.
 */
export function expandPrompts(text: string, prompts: Readonly<Record<string, string>>, options: { keepMissing?: boolean } = {}): { text: string; missing: string[]; problems: string[] } {
  const missing: string[] = [];
  const problems: string[] = [];
  const expand = (text: string, path: readonly string[]): string =>
    text.replace(REFERENCE, (whole, name: string) => {
      if (path.includes(name)) {
        problems.push(`{prompts.${name}} loops: ${[...path, name].join(" → ")}`);
        return whole;
      }
      if (!Object.hasOwn(prompts, name)) {
        if (!missing.includes(name)) missing.push(name);
        return options.keepMissing ? whole : `(${missingValue("prompt", name)})`;
      }
      if (path.length >= MAX_PROMPT_DEPTH) {
        problems.push(`{prompts.${name}} is more than ${MAX_PROMPT_DEPTH} levels deep: ${[...path, name].join(" → ")}`);
        return whole;
      }
      return expand(prompts[name]!, [...path, name]);
    });
  return { text: expand(text, []), missing, problems };
}
