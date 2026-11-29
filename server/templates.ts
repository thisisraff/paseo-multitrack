import { parse } from "yaml";
import shipped from "./shipped.json" with { type: "json" };
import type { PromptedHookSession, PromptedTrack } from "../shared/tracks.ts";
import { parseTrack } from "../shared/track-schema.ts";

// The plugin's templates and its starting set (ADR 0002, decision 55): track files in the package,
// written as yours are, whose steps name prompts of the shipped library (ADR 0011). A plain list that
// the plugin's maintainers edit, not a setting. A template stays here once shipped, because tracks
// based on it inherit its prompts; to stop new trackers getting one, drop it from STARTING_SET.

// Read from shipped.json, the files' text embedded at commit time: Paseo's host bundles the server and
// evaluates it with eval, so the plugin can't find its own folder to read them (scripts/embed-shipped.ts).
const TEMPLATE_FILES: Readonly<Record<string, string>> = shipped.templates;

/** The templates' ids, in the order New track lists them; each is `server/templates/<id>.yaml`. */
const TEMPLATE_IDS = ["feature", "bugfix", "quick", "research", "spike", "dependabot"] as const;

/** Every template the plugin ships, prompts (library references) included. A shipped file that doesn't parse is a packaging bug, so it throws. */
export const TEMPLATES: readonly PromptedTrack[] = TEMPLATE_IDS.map((id) => parseTrack(parse(TEMPLATE_FILES[id]!)));

/** The templates a new tracker starts with, one track each (the built-in tracks), in board order. */
export const STARTING_SET: readonly string[] = ["feature", "quick", "research"];

export function findTemplate(templateId: string): PromptedTrack | undefined {
  return TEMPLATES.find((t) => t.id === templateId);
}

/** The template's prompts by step id: what a track based on it can inherit. */
export function templatePrompts(template: PromptedTrack | undefined): Record<string, string> {
  return Object.fromEntries(template?.steps.flatMap((c) => (c.prompt !== undefined ? [[c.id, c.prompt]] : [])) ?? []);
}

/** The template's hooks by step id: what a track based on it can inherit (ADR 0001). */
export function templateHooks(template: PromptedTrack | undefined): Record<string, PromptedHookSession[]> {
  return Object.fromEntries(template?.steps.flatMap((c) => (c.before ? [[c.id, c.before]] : [])) ?? []);
}
