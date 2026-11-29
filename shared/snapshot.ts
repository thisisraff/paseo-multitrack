import { z } from "zod";

export const prStates = ["merged", "open", "closed"] as const;
export type PrState = (typeof prStates)[number];

/**
 * Where a task's work ended up when it reached Done: a record, not a copy of the work.
 * Best-effort: what couldn't be read is null and explained in `notes` (e.g. "PR: couldn't check").
 */
export const snapshotSchema = z.object({
  at: z.string(),
  branch: z.string().nullable(),
  head: z.string().nullable(),
  base: z.string().nullable(),
  /** Null when there's no PR, or it couldn't be checked (then `notes` says so). */
  pr: z.object({ url: z.string(), number: z.number().nullable(), state: z.enum(prStates) }).nullable(),
  diff: z.object({ files: z.number(), additions: z.number(), deletions: z.number() }).nullable(),
  notes: z.array(z.string()),
});
export type Snapshot = z.output<typeof snapshotSchema>;

export const shortSha = (sha: string) => sha.slice(0, 7);

/** "task/foo @ abc1234 · PR #12 merged · 5 files +120 −30" */
export function snapshotSummary(s: Omit<Snapshot, "at">): string {
  const parts: string[] = [];
  if (s.branch || s.head) parts.push([s.branch, s.head && shortSha(s.head)].filter(Boolean).join(" @ "));
  if (s.pr) parts.push(`PR${s.pr.number !== null ? ` #${s.pr.number}` : ""} ${s.pr.state}`);
  if (s.diff) parts.push(diffSummary(s.diff));
  return parts.join(" · ") || "nothing could be read";
}

export function diffSummary(d: NonNullable<Snapshot["diff"]>): string {
  return `${d.files} ${d.files === 1 ? "file" : "files"} +${d.additions} −${d.deletions}`;
}
