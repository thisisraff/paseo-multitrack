
// A task key (FEAT-12) is the track's key prefix and the task number. Numbers come from one
// sequence per tracker database, so the number alone identifies a task and the prefix is only
// shown, never stored (DESIGN decision 34). Formatting and parsing live together so they can't drift.

/** What a track's `key` must look like. */
export const KEY_PREFIX = /^[A-Z][A-Z0-9]{0,9}$/;

/**
 * The track's own key, else the id upper-cased, letters and digits only. The server passes the template
 * for a track that's gone (`keyOwner`), so a deleted Feature's tasks still say FEAT there; the client
 * knows no templates.
 */
export function keyPrefix(trackId: string, track?: { key?: string }): string {
  return track?.key ?? (trackId.toUpperCase().replace(/[^A-Z0-9]/g, "") || "TASK");
}

export function taskKey(prefix: string, number: number): string {
  return `${prefix}-${number}`;
}

export type TaskRef = { number: number; prefix: string | null } | { id: string };

/** Reads `FEAT-12`, `feat-12`, `#12`, `12` or a `tsk_…` id, ignoring surrounding whitespace and backticks. Null for anything else. */
export function parseTaskRef(text: string): TaskRef | null {
  const ref = text.trim().replace(/^`+|`+$/g, "").trim();
  if (/^tsk_[a-z0-9]+$/.test(ref)) return { id: ref };
  const match = /^(?:([A-Za-z][A-Za-z0-9]*)-|#)?([1-9][0-9]*)$/.exec(ref);
  if (!match) return null;
  return { number: Number(match[2]), prefix: match[1]?.toUpperCase() ?? null };
}
