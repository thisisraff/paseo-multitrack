import type { AgentLevel } from "./agent-choice.ts";
import type { TaskView } from "../shared/rpc.ts";
import type { Step, Track } from "../shared/tracks.ts";
import type { Store } from "./store.ts";
import type { AgentGateway } from "./workflow.ts";

export type CreatedAgent = Awaited<ReturnType<AgentGateway["createAgent"]>>;

/**
 * Starts tracked sessions: a step's agent, or a hook's (Done's included). Paseo announces a new agent before
 * `createAgent` returns, so the workspace is marked as one the tracker is creating in meanwhile,
 * and the lifecycle hook doesn't take the agent for an ad-hoc session.
 */
export class SessionLauncher {
  private readonly store: Store;
  /** Workspaces where a tracked agent is being created right now. */
  private readonly creatingIn = new Map<string, number>();

  constructor(store: Store) {
    this.store = store;
  }

  /** Whether a new agent in this workspace is one the tracker is creating, rather than an ad-hoc session. */
  isCreatingIn(workspaceId: string): boolean {
    return (this.creatingIn.get(workspaceId) ?? 0) > 0;
  }

  /**
   * Creates the agent and registers it under the task. `bind` runs between the two, for a start
   * that also binds the workspace it created, so the timeline reads in the order things happened.
   */
  async launch(
    gateway: AgentGateway,
    input: {
      task: TaskView;
      track: Track;
      step: Step;
      /** A hook session's name: the agent is the hook's (decision 49), not a run of the step. */
      hook?: string;
      title: string;
      prompt: string;
      /** The agent settings above the session defaults (`agentLevels`); the gateway adds those. */
      agent: AgentLevel[];
      base?: string;
      checkoutBranch?: string;
    },
    bind?: (created: CreatedAgent) => void,
  ): Promise<CreatedAgent> {
    const { task, hook, title } = input;
    const workspaceId = task.workspaceId;
    if (workspaceId) this.creatingIn.set(workspaceId, (this.creatingIn.get(workspaceId) ?? 0) + 1);
    let created: CreatedAgent;
    try {
      created = await gateway.createAgent({
        task, track: input.track, step: input.step, agent: input.agent, title, prompt: input.prompt,
        ...(input.checkoutBranch ? { checkoutBranch: input.checkoutBranch } : input.base ? { base: input.base } : {}),
      });
    } finally {
      if (workspaceId) this.creatingIn.set(workspaceId, (this.creatingIn.get(workspaceId) ?? 1) - 1);
    }
    bind?.(created);
    this.store.attachAgent({ taskId: task.id, agentId: created.agentId, stepId: input.step.id, ...(hook ? { role: "hook", hook } : { role: "step" }), title, state: "working", provider: created.provider });
    return created;
  }
}
