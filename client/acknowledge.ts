import * as Sdk from "@getpaseo/plugin/client/react-native";
import { useEffect, useRef, useState } from "react";
import type { CardView } from "../shared/rpc.ts";
import { doneArchives } from "../shared/done-actions.ts";
import { DONE, stepLabel, findStep, isAgentStep, isScriptStep, type Track } from "../shared/tracks.ts";

// A host without toasts still runs the plugin; its actions just don't answer back.
const useHostToast: typeof Sdk.useToast = (Sdk as Partial<typeof Sdk>).useToast ?? (() => ({ show() {}, error() {} }));

/** How long after your move settled its step change still counts as yours when the board shows it. */
const OWN_MS = 10_000;
/**
 * Tasks you're moving yourself. A poll can see the new step before the RPC answers, so a move counts
 * as yours from the moment it starts; `seen` says the board already showed it while it ran.
 */
const ownMoves = new Map<string, { pending: number; seen: boolean; settledAt?: number }>();

/** A task the mutation moves: the board doesn't flash its step change, whenever a poll catches it. */
export function ownMove(id: string) {
  return {
    onMutate: () => {
      ownMoves.set(id, { pending: (ownMoves.get(id)?.pending ?? 0) + 1, seen: false });
    },
    onSettled: () => {
      const own = ownMoves.get(id);
      if (!own || --own.pending > 0) return;
      // Already shown: a later change is an agent's. Not yet: the refresh after the move shows it.
      if (own.seen) ownMoves.delete(id);
      else {
        own.settledAt = Date.now();
        // A move that never changed the step (an Approve that stays put) isn't seen; drop it once it expires.
        setTimeout(() => ownMoves.get(id) === own && own.pending === 0 && ownMoves.delete(id), OWN_MS);
      }
    },
  };
}

/**
 * Every action is acknowledged (decision 62): a mutation's `onSuccess` calls this with what it did,
 * and errors stay inline in the view. A mutation that moves a task also spreads `ownMove`.
 */
export function useAcknowledge(): (message: string) => void {
  const toast = useHostToast();
  return (message) => toast.show(message, { variant: "success" });
}

/** What a move says it did: where the task went, and what that started. */
export function movedMessage(track: Track | undefined, stepId: string, options: { runAutomation: boolean; doneActions: boolean }): string {
  const name = stepLabel(track, stepId);
  const step = track && findStep(track, stepId);
  if (step && isAgentStep(step) && options.runAutomation) return `Moved to ${name} · ${name} agent starting`;
  if (step && isScriptStep(step) && options.runAutomation) return `Moved to ${name} · running ${step.script!.command}`;
  if (stepId === DONE.id && options.doneActions && track && doneArchives(track)) return `Moved to ${name} · cleaning up the workspace`;
  return `Moved to ${name}`;
}

/** How long a card that moved on its own stays outlined. */
export const FLASH_MS = 1500;

/**
 * The tasks whose step changed since the last board, other than the first one and your own moves:
 * an agent's outcome moved them, so the board marks them for a moment. Each flash has its own timer,
 * so a quick refetch doesn't cut an earlier one short.
 */
export function useStepFlashes(tasks: readonly CardView[] | undefined): ReadonlySet<string> {
  const previous = useRef<Map<string, string> | null>(null);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [flashing, setFlashing] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!tasks) return;
    const before = previous.current;
    previous.current = new Map(tasks.map((t) => [t.id, `${t.trackId}/${t.stepId}`]));
    if (!before) return;
    const now = Date.now();
    for (const t of tasks) {
      const was = before.get(t.id);
      if (was === undefined || was === previous.current.get(t.id)) continue;
      const own = ownMoves.get(t.id);
      if (own && own.pending > 0) {
        own.seen = true;
        continue;
      }
      ownMoves.delete(t.id);
      if (own?.settledAt !== undefined && now - own.settledAt < OWN_MS) continue;
      clearTimeout(timers.current.get(t.id));
      setFlashing((s) => new Set(s).add(t.id));
      timers.current.set(
        t.id,
        setTimeout(() => {
          timers.current.delete(t.id);
          setFlashing((s) => {
            const next = new Set(s);
            next.delete(t.id);
            return next;
          });
        }, FLASH_MS),
      );
    }
  }, [tasks]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return flashing;
}
