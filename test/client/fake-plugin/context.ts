// A fake of the client context `contribute()` gets: it records the panels, screens opened, settings and composer
// pills the plugin asks for; Command Center items are accepted and dropped. `setHost(fake.client)` makes `client/host.ts` use it.
// `fakeSidebarItemProps` is what Paseo hands a sidebar item.
import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginButton,
  PluginClientContext,
  PluginComposerPillContribution,
  PluginOpenScreenInput,
  PluginPopoverProps,
  PluginScreenLocation,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import type { ComponentType } from "react";

export interface FakePill {
  agentId: string;
  workspaceId: string;
  button: PluginButton;
  updates: number;
  removed: boolean;
}

/** `rpc` answers the plugin's RPC calls, e.g. `sessions.live` for the live-sessions feed; none by default. */
export function fakeClientContext({ rpc }: { rpc?: (method: string, input: unknown) => Promise<unknown> } = {}) {
  const panels: { id: string; workspaceId: string; agentId?: string; location?: string }[] = [];
  const surfaces: string[] = [];
  const screens: PluginOpenScreenInput[] = [];
  const settings: string[] = [];
  const pills: FakePill[] = [];
  const client = {
    openPanel: (id: string, options: { workspaceId: string; agentId?: string; location?: string }) => void panels.push({ id, ...options }),
    openSurface: (id: string) => void surfaces.push(id),
    openScreen: (input: PluginOpenScreenInput) => void screens.push(input),
    openSettings: (id: string) => void settings.push(id),
    addCommandCenterItem: () => () => {},
    rpc: (contract: { name: string }, input: unknown) => (rpc ? rpc(contract.name, input) : Promise.reject(new Error(`no RPC ${contract.name}`))),
    addComposerPill({ agentId, workspaceId, button }: PluginComposerPillContribution) {
      const pill: FakePill = { agentId, workspaceId, button, updates: 0, removed: false };
      pills.push(pill);
      return {
        update(patch: Partial<PluginButton>) {
          pill.button = { ...pill.button, ...patch };
          pill.updates++;
        },
        remove() {
          pill.removed = true;
        },
      };
    },
  } as Partial<PluginClientContext> as PluginClientContext;
  return { client, panels, surfaces, screens, settings, pills, livePills: () => pills.filter((p) => !p.removed) };
}

/** A sidebar item's props on a wide layout, recording the popovers it opens. */
export function fakeSidebarItemProps(theme: PluginTheme, currentScreen: PluginScreenLocation | null = null) {
  const popovers: ComponentType<PluginPopoverProps>[] = [];
  const screens: PluginOpenScreenInput[] = [];
  const props: PluginSidebarItemProps = {
    theme,
    host: { id: "local", label: "Local" },
    layout: { compact: false, platform: "web" },
    currentScreen,
    openScreen: (input) => void screens.push(input),
    openPopover: (Content) => void popovers.push(Content),
  };
  return { props, popovers, screens };
}
