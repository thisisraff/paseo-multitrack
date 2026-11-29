import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import type { LiveSessionView } from "../shared/rpc.ts";
import { openTaskOf } from "./host.ts";
import { liveSessions } from "./live-sessions.ts";
import { MULTITRACK_ICON } from "./icon.ts";

// Built in its own function, never in the sync loop: Hermes gives a loop body's `const` one binding for
// the whole loop, so a press handler made there would open the last session's task (decision 26).
function pillButton(session: LiveSessionView) {
  return {
    title: `Show task ${session.key}: ${session.title}`,
    label: session.ball === "needs_me" ? `${session.key} · Needs you` : session.key,
    icon: MULTITRACK_ICON,
    behavior: { kind: "action" as const, onPress: () => openTaskOf(session) },
  };
}

/** The task chips in Paseo's composer (decision 22), one per live session of a task, synced to a list of sessions. */
export function createTaskPills(client: Pick<PluginClientContext, "addComposerPill">) {
  const pills = new Map<string, { text: string; registration: PluginButtonRegistration }>();
  return {
    sync(sessions: readonly LiveSessionView[]) {
      const live = new Set<string>();
      for (const session of sessions) {
        live.add(session.agentId);
        const button = pillButton(session);
        // The press target is the session's task and workspace, so they count as part of the chip's text.
        const text = `${button.label}\n${button.title}\n${session.taskId}\n${session.workspaceId}`;
        let held = pills.get(session.agentId);
        if (held && !held.text.endsWith(`\n${session.workspaceId}`)) {
          // The pill is registered on its workspace, so a moved session needs a new registration.
          held.registration.remove();
          held = undefined;
        }
        if (!held) {
          pills.set(session.agentId, { text, registration: client.addComposerPill({ id: "task", workspaceId: session.workspaceId, agentId: session.agentId, button }) });
        } else if (held.text !== text) {
          // Updating a pill re-renders Paseo's composer next to the user's input: only when its text changed.
          held.registration.update(button);
          held.text = text;
        }
      }
      for (const [agentId, held] of pills) {
        if (live.has(agentId)) continue;
        held.registration.remove();
        pills.delete(agentId);
      }
    },
    clear() {
      for (const held of pills.values()) held.registration.remove();
      pills.clear();
    },
  };
}

/** Keeps the chips in step with the live-sessions feed, which it starts. A failed round keeps the chips as they were. */
export function startTaskPills(client: PluginClientContext): () => void {
  const pills = createTaskPills(client);
  const stopFeed = liveSessions.start(client);
  const sync = () => pills.sync(liveSessions.get());
  const unsubscribe = liveSessions.subscribe(sync);
  // The feed outlives a plugin reload within the same bundle, and it only notifies of a change.
  sync();
  return () => {
    unsubscribe();
    stopFeed();
    pills.clear();
  };
}
