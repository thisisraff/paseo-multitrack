import type { PluginBeforeRequests, PluginHandlerContext } from "@getpaseo/plugin/server";

// Taken from the plugin SDK, which Paseo provides: @getpaseo/client and @getpaseo/protocol aren't
// host modules, so Paseo's server bundle can't resolve them in an install without dev dependencies.
export type PaseoApi = PluginHandlerContext["paseo"];
export type AgentSessionConfig = PluginBeforeRequests["agent.create"]["config"];

/**
 * The MCP server runs outside any hook or RPC, so it has no `PaseoApi` of its own. The plugin
 * process holds a single one for its lifetime and passes it to every hook and RPC; we remember
 * the latest we've seen. The calling agent's own `agent.create` hook normally fires first.
 */
export class PaseoRef {
  private paseo: PaseoApi | null = null;

  remember(paseo: PaseoApi): void {
    this.paseo = paseo;
  }

  current(): PaseoApi | null {
    return this.paseo;
  }
}
