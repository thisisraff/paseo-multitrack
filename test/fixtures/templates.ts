import { SHIPPED_LIBRARY } from "../../server/prompt-library.ts";
import { TEMPLATES, findTemplate } from "../../server/templates.ts";
import { expandPrompts } from "../../shared/library.ts";
import { trackSource, trackView, type PromptedTrack, type Track, type TrackSource } from "../../shared/tracks.ts";

// The templates as tests use them: the built-in tracks' (every template but Dependabot), and Dependabot's.

export const BUILTIN_PROMPTED_TRACKS: readonly PromptedTrack[] = TEMPLATES.filter((t) => t.id !== "dependabot");
export const builtinPromptedTracks = trackSource(BUILTIN_PROMPTED_TRACKS);
export const DEPENDABOT_TEMPLATE: PromptedTrack = findTemplate("dependabot")!;

/** The built-in tracks as tracks.list sends them, without prompts: what the client knows. */
export const BUILTIN_TRACKS: Track[] = BUILTIN_PROMPTED_TRACKS.map(trackView);
export const builtinTracks: TrackSource = trackSource(BUILTIN_TRACKS);

/** The shipped library's texts, as a start without your library or a project prompt reads them. */
export const SHIPPED_PROMPTS: Readonly<Record<string, string>> = SHIPPED_LIBRARY.texts();

/** A prompt with its library references expanded from the shipped library. */
export function expanded(prompt: string): string {
  return expandPrompts(prompt, SHIPPED_PROMPTS).text;
}
