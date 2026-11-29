import type { PluginClientContext, PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge, type WorkspaceRowBadgeTone } from "@getpaseo/plugin/client/ui";
import type { BallState } from "../shared/ball.ts";
import type { LiveSessionView } from "../shared/rpc.ts";
import { useLiveSessions } from "./live-sessions.ts";
import { MULTITRACK_ICON } from "./icon.ts";

// The board's colours, in the badge's own tones. A backlog task has no workspace, so never shows one.
const TONE: Record<BallState, WorkspaceRowBadgeTone> = { needs_me: "warning", failed: "danger", working: "info", done: "success", idle: "muted", backlog: "muted" };
const STATE: Partial<Record<BallState, string>> = { needs_me: "Needs you", failed: "Failed" };

/** The badge on a workspace's sidebar row (decision 22): its task's key and ball, or null when no live session there is a task's. */
export function taskBadge(sessions: readonly LiveSessionView[], workspaceId: string) {
  const here = sessions.filter((s) => s.workspaceId === workspaceId);
  // A main checkout can hold several tasks: the one that needs you wins.
  const session = here.find((s) => STATE[s.ball]) ?? here[0];
  if (!session) return null;
  const state = STATE[session.ball];
  return {
    hasPr: session.hasPr,
    label: state ? `${session.key} · ${state}` : session.key,
    tone: TONE[session.ball],
    accessibilityLabel: `Task ${session.key} in ${session.step}${state ? `, ${state.toLowerCase()}` : ""}`,
  };
}

export function TaskWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const badge = taskBadge(useLiveSessions(), workspaceId);
  if (!badge) return null;
  const { hasPr, ...props } = badge;
  // Paseo puts its "·" only between its own items, not before a plugin's. With a PR the host's PR item precedes the badge;
  // without one the row may hold nothing else, and a leading dot would dangle.
  // shortcut: guesses from the PR alone (a hidden PR item, or a branch shown without a PR, gets it wrong); drop it once Paseo separates plugin badges itself.
  return (
    <>
      {hasPr ? <WorkspaceRowBadge label="·" tone="muted" accessibilityLabel="" /> : null}
      <WorkspaceRowBadge {...props} />
    </>
  );
}

export function addTaskBadges(client: PluginClientContext): () => void {
  return client.addWorkspaceRowBadgeItem({ id: "task", title: "Task", icon: MULTITRACK_ICON, Component: TaskWorkspaceBadge });
}
