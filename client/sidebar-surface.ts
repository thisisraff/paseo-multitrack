import type { PluginTheme } from "@getpaseo/plugin";

/**
 * The colour of Paseo's explorer sidebar, for the task pane beside the board and the doc, so the Task panel looks
 * the same there as beside a session. The plugin theme doesn't carry `surfaceSidebar`, so
 * on the web this reads the CSS variable Paseo's styles define for it, which follows any theme, a plugin's too.
 */
// shortcut: off the web, and if the variable is ever renamed, the pane keeps surface0. Drop when the theme has the colour.
export function sidebarSurface(theme: PluginTheme, web: boolean): string {
  const { surface0 } = theme.colors;
  return web ? `var(--colors-surface-sidebar, ${surface0})` : surface0;
}
