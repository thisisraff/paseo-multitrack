import type { PluginTheme } from "@getpaseo/plugin";
import type { ViewStyle } from "react-native";
import type { BallState } from "../shared/ball.ts";
import type { TaskAgentView } from "../shared/rpc.ts";
import type { StatusTone } from "./ui.tsx";

export function ballColor(state: BallState, theme: PluginTheme): string {
  switch (state) {
    case "needs_me":
      return theme.colors.statusWarning;
    case "failed":
      return theme.colors.statusDanger;
    case "working":
      return theme.colors.accent;
    case "done":
      return theme.colors.statusSuccess;
    default:
      return theme.colors.foregroundMuted;
  }
}

/** A task's ball as a status mark: Backlog is idle. */
export function ballTone(state: BallState): StatusTone {
  return state === "backlog" ? "idle" : state;
}

/** How a session looks in the switcher: waiting on you, running, failed, finished, or out of play. */
export function agentTone(agent: Pick<TaskAgentView, "state" | "outcome">): StatusTone {
  switch (agent.state) {
    case "permission":
      return "needs_me";
    case "working":
      return "working";
    case "failed":
      return "failed";
    case "finished":
      return agent.outcome?.kind === "question" || agent.outcome?.kind === "blocked" ? "needs_me" : agent.outcome ? "done" : "idle";
    default:
      return "idle";
  }
}

/** An archived task, shown only with Show archived on, is dimmed. */
export const ARCHIVED_OPACITY = 0.55;

/** react-native-web passes CSS transitions through; native has no such style. */
export const FADE = { transitionProperty: "opacity", transitionDuration: "150ms" } as ViewStyle;
