import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginTheme } from "@getpaseo/plugin";
import { sidebarSurface } from "../client/sidebar-surface.ts";

const theme = { colors: { surface0: "#123456" } } as PluginTheme;

test("on the web the task pane takes the host's sidebar colour, with surface0 behind it", () => {
  assert.equal(sidebarSurface(theme, true), "var(--colors-surface-sidebar, #123456)");
});

test("off the web the task pane keeps surface0", () => {
  assert.equal(sidebarSurface(theme, false), "#123456");
});
