import { test } from "node:test";
import assert from "node:assert/strict";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { BoardSurface } from "../../client/BoardSurface.tsx";
import { UNATTENDED_HINT } from "../../client/providers.ts";
import { boardGetRpc, hostSettingsGetRpc, hostSettingsSaveRpc, projectsListRpc, sessionModesRpc, sessionProvidersRpc, type ProviderInfo } from "../../shared/rpc.ts";
import { hostSettingsSchema, type HostSettingsValues } from "../../shared/settings.ts";
import { THEME, board, taskView } from "./fixtures.ts";
import { focusManager } from "@tanstack/react-query";
import { act, fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

const PROPS = { theme: THEME, host: { id: "local", label: "Local" }, layout: { compact: false, platform: "web" } } as PluginSurfaceProps;
const SETUP = "Set up a provider";
const BOARD_TASK = "Flag stale tasks";

const ready = (id: string, label: string, defaultMode: ProviderInfo["defaultMode"] = null): ProviderInfo => ({ id, label, status: "ready", defaultMode });

type List = { providers: ProviderInfo[]; error: string | null };

/** The Tasks page with `saved` host settings, and `lists` answered in turn by `session.providers` (the last one repeats). */
function renderSurface({
  saved = hostSettingsSchema.parse({}),
  lists = [{ providers: [ready("claude", "Claude")], error: null }],
  modesReady = Promise.resolve(),
}: { saved?: HostSettingsValues; lists?: (List | Error)[]; modesReady?: Promise<void> } = {}) {
  const saves: unknown[] = [];
  let current = saved;
  let asked = 0;
  const view = renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      on(boardGetRpc, () => board([taskView({ id: "tsk_1", title: BOARD_TASK, stepId: "build" })])),
      on(projectsListRpc, () => ({ projects: [] })),
      on(hostSettingsGetRpc, () => current),
      on(hostSettingsSaveRpc, (patch) => {
        saves.push(patch);
        current = hostSettingsSchema.parse({ ...current, ...patch });
        return current;
      }),
      on(sessionProvidersRpc, () => {
        const answer = lists[Math.min(asked++, lists.length - 1)]!;
        if (answer instanceof Error) throw answer;
        return answer;
      }),
      on(sessionModesRpc, async ({ provider }) => (await modesReady, { provider: provider ?? "claude", modes: [{ id: "plan", label: "Plan" }, { id: "full", label: "Full access" }], defaultModeId: null, staleDefaultModeId: null, error: null })),
    ],
  });
  return { ...view, saves };
}

const ariaDisabled = (label: string) => (screen.getByLabelText(label) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true";

test("with no default provider saved, the page shows provider setup instead of the board, even with one provider", async () => {
  renderSurface();
  assert.ok(await screen.findByText(SETUP));
  assert.ok(screen.getByLabelText("Claude"));
  assert.ok(!screen.queryByText(BOARD_TASK));
});

test("once a default provider is saved, the page shows the board", async () => {
  renderSurface({ saved: hostSettingsSchema.parse({ sessions: { defaultProvider: "claude" } }) });
  assert.ok(await screen.findByText(BOARD_TASK));
  assert.ok(!screen.queryByText(SETUP));
});

test("each provider shows its state; only a ready one can be picked, even while another is still loading", async () => {
  renderSurface({
    lists: [
      {
        providers: [
          { ...ready("opencode", "OpenCode"), status: "loading" },
          ready("claude", "Claude"),
          ready("gemini", "Gemini"),
          { ...ready("copilot", "Copilot"), status: "error", error: "Provider copilot is not available" },
          { ...ready("pi", "Pi"), status: "unavailable", error: "pi not found on PATH" },
          { ...ready("codex", "Codex"), status: "disabled" },
        ],
        error: null,
      },
    ],
  });
  await screen.findByText(SETUP);
  assert.ok(screen.getByText("Checking that it works…"));
  assert.ok(screen.getByText("Provider copilot is not available"));
  assert.ok(screen.getByText("pi not found on PATH"));
  assert.ok(screen.getByText("Turned off in Paseo"));
  assert.ok(ariaDisabled("Save and open the board"));
  fireEvent.click(screen.getByLabelText("Copilot"));
  fireEvent.click(screen.getByLabelText("OpenCode"));
  assert.ok(ariaDisabled("Save and open the board"));
  fireEvent.click(screen.getByLabelText("Claude"));
  await waitFor(() => assert.ok(!ariaDisabled("Save and open the board")));
});

test("a provider list that can't be read shows the error and a retry that reads it again", async () => {
  renderSurface({ lists: [{ providers: [], error: "daemon too old" }, { providers: [ready("claude", "Claude")], error: null }] });
  assert.ok(await screen.findByText("Couldn't list Paseo's providers: daemon too old"));
  fireEvent.click(screen.getByLabelText("Retry"));
  assert.ok(await screen.findByLabelText("Claude"));
});

test("a picked provider offers its modes from Provider default, with the warning, and saving keeps Provider default unsaved", async () => {
  const { saves } = renderSurface({ lists: [{ providers: [ready("claude", "Claude", { id: "ask", label: "Ask" }), ready("codex", "Codex")], error: null }] });
  fireEvent.click(await screen.findByLabelText("Codex"));
  fireEvent.click(await screen.findByLabelText("Claude"));
  assert.ok(await screen.findByLabelText("Provider default (Ask)"));
  assert.ok(screen.getByText(UNATTENDED_HINT));
  fireEvent.click(screen.getByLabelText("Save and open the board"));
  await waitFor(() => assert.equal(saves.length, 1));
  assert.deepEqual(saves[0], { sessions: { defaultModels: {}, defaultEfforts: {}, defaultModes: {}, defaultProvider: "claude" } });
  assert.ok(await screen.findByText(BOARD_TASK));
});

test("saving with a mode picked saves it as the provider's default mode, then the board shows", async () => {
  const { saves } = renderSurface();
  fireEvent.click(await screen.findByLabelText("Claude"));
  fireEvent.click(await screen.findByLabelText("Full access"));
  assert.ok(!screen.queryByText(UNATTENDED_HINT));
  fireEvent.click(screen.getByLabelText("Save and open the board"));
  await waitFor(() => assert.equal(saves.length, 1));
  assert.deepEqual(saves[0], { sessions: { defaultModels: {}, defaultEfforts: {}, defaultModes: { claude: "full" }, defaultProvider: "claude" } });
  assert.ok(await screen.findByText(BOARD_TASK));
  assert.ok(!screen.queryByText(SETUP));
});

test("while a provider is still loading, the list is read again until Paseo settles it", async () => {
  const loading = { providers: [{ ...ready("opencode", "OpenCode"), status: "loading" as const }], error: null };
  renderSurface({ lists: [loading, loading, { providers: [ready("opencode", "OpenCode")], error: null }] });
  assert.ok(await screen.findByText("Checking that it works…"));
  // Interval reads only run while the page is focused.
  act(() => focusManager.setFocused(true));
  await waitFor(() => assert.ok(!screen.queryByText("Checking that it works…")), { timeout: 4000 });
  fireEvent.click(screen.getByLabelText("OpenCode"));
  await waitFor(() => assert.ok(!ariaDisabled("Save and open the board")));
});

test("saving before the modes load keeps the mode the settings file already has for the provider", async () => {
  const { saves } = renderSurface({ saved: hostSettingsSchema.parse({ sessions: { defaultModes: { claude: "full" } } }), modesReady: new Promise(() => {}) });
  fireEvent.click(await screen.findByLabelText("Claude"));
  await waitFor(() => assert.ok(!ariaDisabled("Save and open the board")));
  fireEvent.click(screen.getByLabelText("Save and open the board"));
  await waitFor(() => assert.equal(saves.length, 1));
  assert.deepEqual(saves[0], { sessions: { defaultModels: {}, defaultEfforts: {}, defaultModes: { claude: "full" }, defaultProvider: "claude" } });
});

test("until the first settings read answers, the page shows neither the board nor setup; then setup shows", async () => {
  let answer!: (values: HostSettingsValues) => void;
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      on(boardGetRpc, () => board([taskView({ id: "tsk_1", title: BOARD_TASK, stepId: "build" })])),
      on(hostSettingsGetRpc, () => new Promise<HostSettingsValues>((resolve) => (answer = resolve))),
    ],
  });
  // Long enough for a mounted board to have read and drawn its tasks.
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.ok(!screen.queryByText(BOARD_TASK));
  assert.ok(!screen.queryByText(SETUP));
  await act(async () => answer(hostSettingsSchema.parse({})));
  assert.ok(await screen.findByText(SETUP));
  assert.ok(!screen.queryByText(BOARD_TASK));
});

test("settings that can't be read show the board", async () => {
  renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      on(boardGetRpc, () => board([taskView({ id: "tsk_1", title: BOARD_TASK, stepId: "build" })])),
      on(hostSettingsGetRpc, () => Promise.reject(new Error("settings file unreadable"))),
    ],
  });
  assert.ok(await screen.findByText(BOARD_TASK));
  assert.ok(!screen.queryByText(SETUP));
});

test("settings that can't be read keep the board while they are read again", async () => {
  let reads = 0;
  const { client } = renderWithClient(<BoardSurface {...PROPS} />, {
    rpc: [
      on(boardGetRpc, () => board([taskView({ id: "tsk_1", title: BOARD_TASK, stepId: "build" })])),
      on(hostSettingsGetRpc, () => (reads++ === 0 ? Promise.reject(new Error("settings file unreadable")) : new Promise<HostSettingsValues>(() => {}))),
    ],
  });
  assert.ok(await screen.findByText(BOARD_TASK));
  await act(async () => void client.refetchQueries());
  await waitFor(() => assert.equal(reads, 2));
  assert.ok(screen.queryByText(BOARD_TASK));
});

test("with exactly one ready provider it is picked already, so Save works straight away", async () => {
  const { saves } = renderSurface({ lists: [{ providers: [ready("claude", "Claude"), { ...ready("codex", "Codex"), status: "disabled" }], error: null }] });
  await screen.findByLabelText("Claude");
  await waitFor(() => assert.ok(!ariaDisabled("Save and open the board")));
  fireEvent.click(screen.getByLabelText("Save and open the board"));
  await waitFor(() => assert.equal(saves.length, 1));
  assert.equal((saves[0] as HostSettingsValues).sessions.defaultProvider, "claude");
});

test("a provider picked because it was the only ready one stays picked when another becomes ready", async () => {
  const { saves } = renderSurface({
    lists: [
      { providers: [ready("claude", "Claude"), { ...ready("codex", "Codex"), status: "loading" }], error: null },
      { providers: [ready("claude", "Claude"), ready("codex", "Codex")], error: null },
    ],
  });
  await screen.findByLabelText("Claude");
  await waitFor(() => assert.ok(!ariaDisabled("Save and open the board")));
  // Interval reads only run while the page is focused.
  act(() => focusManager.setFocused(true));
  await waitFor(() => assert.ok(!ariaDisabled("Codex")), { timeout: 4000 });
  assert.ok(!ariaDisabled("Save and open the board"));
  fireEvent.click(screen.getByLabelText("Save and open the board"));
  await waitFor(() => assert.equal(saves.length, 1));
  assert.equal((saves[0] as HostSettingsValues).sessions.defaultProvider, "claude");
});

test("with no provider ready it says what to do and offers a refresh that reads the list again", async () => {
  renderSurface({ lists: [{ providers: [{ ...ready("codex", "Codex"), status: "disabled" }], error: null }, { providers: [ready("claude", "Claude")], error: null }] });
  assert.ok(await screen.findByText(/No provider is ready/));
  fireEvent.click(screen.getByLabelText("Refresh"));
  assert.ok(await screen.findByLabelText("Claude"));
  await waitFor(() => assert.ok(!screen.queryByText(/No provider is ready/)));
});

test("Skip for now opens the board without saving a provider", async () => {
  const { saves } = renderSurface({ lists: [{ providers: [], error: null }] });
  fireEvent.click(await screen.findByLabelText("Skip for now"));
  assert.ok(await screen.findByText(BOARD_TASK));
  assert.equal(saves.length, 0);
});
