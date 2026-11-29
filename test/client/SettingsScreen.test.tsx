import { test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";
import type { z } from "zod";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ProjectFilesSection } from "../../client/ProjectFilesSection.tsx";
import { SettingsScreen } from "../../client/SettingsScreen.tsx";
import { hostSettingsGetRpc, hostSettingsSaveRpc, projectFilesListRpc, sessionModelsRpc, sessionModesRpc, sessionProvidersRpc, type ProviderInfo } from "../../shared/rpc.ts";
import { hostSettingsSchema, type HostSettingsValues } from "../../shared/settings.ts";
import { parseProjectFile, PROJECT_FILE, SAMPLE_PROJECT_FILE } from "../../shared/project-file.ts";
import { THEME } from "./fixtures.ts";
import { copied, resetClipboard } from "./fake-plugin/react-native.tsx";
import { focusManager } from "@tanstack/react-query";
import { act, fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

const QA = { command: "npm run dev -- --port {port}", url: "http://127.0.0.1:{port}/", notes: "Sign in as demo." };

function renderFiles(projects: z.output<typeof projectFilesListRpc.output>["projects"]) {
  return renderWithClient(<ProjectFilesSection theme={THEME} />, { rpc: [on(projectFilesListRpc, () => ({ projects }))] });
}

// A project row's name starts with the project's name, then its path and chips.
const row = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}, `) });
const expanded = (name: string) => attr(row(name), "aria-expanded") === "true";
const visible = (text: string | RegExp) => !(screen.getByText(text) as unknown as { closest(s: string): unknown }).closest('[style*="display: none"]');

test("a project with a file starts collapsed with its chips, and expanded lists its commands, its prompts and the qa line, with no inputs", async () => {
  renderFiles([
    {
      name: "app",
      path: "/repo/app",
      file: { state: "ok", file: { commands: { lint: { command: "npm run lint" }, qa: QA, deploy: { command: "./deploy.sh" } }, prompts: { deploy: "Say what deploying takes." }, warnings: [] } },
    },
  ]);
  assert.ok(await screen.findByText("/repo/app"));
  assert.ok(screen.getByText("qa") && screen.getByText("deploy"));
  assert.ok(screen.getByRole("button", { name: "app, /repo/app, qa, deploy" }));
  assert.ok(!expanded("app"));
  assert.ok(!visible("npm run lint"));
  fireEvent.click(row("app"));
  assert.ok(expanded("app"));
  assert.ok(visible("commands.lint") && visible("npm run lint"));
  assert.ok(visible("commands.qa") && visible(QA.command));
  assert.ok(visible(`${QA.url} · ${QA.notes}`));
  assert.ok(visible("commands.deploy") && visible("./deploy.sh"));
  assert.ok(visible("prompts.deploy") && visible("Say what deploying takes."));
  assert.ok(screen.queryByRole("textbox") === null);
});

test("a file without qa or deploy has amber chips, a deploy prompt alone counts as deploy, and a file with warnings starts expanded", async () => {
  renderFiles([
    { name: "docs", path: "/repo/docs", file: { state: "ok", file: { commands: {}, prompts: {}, warnings: [] } } },
    { name: "site", path: "/repo/site", file: { state: "ok", file: { commands: { qa: QA }, prompts: { deploy: "Plan it" }, warnings: ["deploy.timeoutMinutes is ignored"] } } },
  ]);
  assert.ok(await screen.findByText("no qa"));
  assert.equal(screen.getAllByText("no deploy").length, 1);
  assert.ok(screen.getByText("deploy"));
  assert.ok(!expanded("docs"));
  assert.ok(expanded("site"));
  assert.ok(visible("deploy.timeoutMinutes is ignored"));
});

test("a project with no file has a chip and Copy sample in its row, which reads Copied, and expanding shows the sample", async () => {
  resetClipboard();
  renderFiles([{ name: "app", path: "/repo/app", file: { state: "missing" } }]);
  assert.ok(await screen.findByText("no project file"));
  assert.ok(screen.getByText(`Commands and prompts come from each repo's project file, ${PROJECT_FILE}. Read-only here: edit and commit the file.`), "the path is in the visible text");
  assert.ok(!expanded("app"));
  fireEvent.click(screen.getByRole("button", { name: `Copy a sample ${PROJECT_FILE}` }));
  await screen.findByText("Copied");
  assert.deepEqual(copied, [SAMPLE_PROJECT_FILE]);
  fireEvent.click(row("app"));
  assert.ok(visible(/lint: npm run lint/));
});

test("a broken file starts expanded with its chip and its error", async () => {
  renderFiles([{ name: "app", path: "/repo/app", file: { state: "error", error: "qa.url: the URL must start with http:// or https://" } }]);
  assert.ok(await screen.findByText("can't read file"));
  assert.ok(expanded("app"));
  assert.ok(visible("qa.url: the URL must start with http:// or https://"));
});

test("no projects, and a list that fails, say so", async () => {
  const { unmount } = renderFiles([]);
  assert.ok(await screen.findByText("No projects in Paseo yet."));
  unmount();
  renderWithClient(<ProjectFilesSection theme={THEME} />, {
    rpc: [on(projectFilesListRpc, () => { throw new Error("the tracker is down"); })],
  });
  assert.ok(await screen.findByText(/Couldn't read the project files: the tracker is down/));
});

test("the sample is a valid project file, with Deploy's command and prompt and no warnings", () => {
  const sample = parseProjectFile(parse(SAMPLE_PROJECT_FILE));
  assert.deepEqual(Object.keys(sample.commands), ["lint", "test", "qa", "deploy"]);
  assert.deepEqual([Object.keys(sample.prompts), sample.warnings], [["deploy"], []]);
});

type ProviderList = { providers: ProviderInfo[]; error: string | null };
type Models = z.output<typeof sessionModelsRpc.output>;
type Modes = z.output<typeof sessionModesRpc.output>;

const OPUS = { id: "opus", label: "Opus", thinking: [{ id: "high", label: "High" }], defaultThinkingId: null };

function renderScreen(
  saved: HostSettingsValues = hostSettingsSchema.parse({}),
  providers?: ProviderList | (() => ProviderList),
  { compact = false, models, modes, save }: { compact?: boolean; models?: (provider: string) => Partial<Models>; modes?: (provider: string) => Partial<Modes>; save?: () => Promise<never> } = {},
) {
  const saves: unknown[] = [];
  let current = saved;
  const view = renderWithClient(<SettingsScreen {...({ theme: THEME, layout: { compact, platform: "web" } } as unknown as PluginSurfaceProps)} />, {
    rpc: [
      ...(providers ? [on(sessionProvidersRpc, () => (typeof providers === "function" ? providers() : providers))] : []),
      on(hostSettingsGetRpc, () => current),
      on(hostSettingsSaveRpc, (patch) => {
        saves.push(patch);
        if (save) return save();
        current = { ...current, ...patch } as HostSettingsValues;
        return current;
      }),
      on(projectFilesListRpc, () => ({ projects: [] })),
      on(sessionModelsRpc, ({ provider }) => ({ provider: provider!, models: [OPUS], defaultModelId: "opus", error: null, ...models?.(provider!) })),
      on(sessionModesRpc, ({ provider }) => ({
        provider: provider!,
        modes: [{ id: "auto", label: "Auto" }],
        defaultModeId: "auto",
        staleDefaultModeId: null,
        error: null,
        ...modes?.(provider!),
      })),
    ],
  });
  return { ...view, saves };
}

const provider = (id: string, label: string, defaultMode: ProviderInfo["defaultMode"] = null): ProviderInfo => ({ id, label, status: "ready", defaultMode });
const attr = (el: unknown, name: string) => (el as { getAttribute(n: string): string | null }).getAttribute(name);
/** The cell's Dropdown button, whose name is "<Provider> <field>: <current choice>". */
const cell = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}:`) });
const shows = (name: string, choice: string) => !!screen.queryByRole("button", { name: `${name}: ${choice}` });
const choices = (name: string) => {
  fireEvent.click(cell(name));
  const labels = screen.getAllByRole("menuitemradio").map((i) => (i as unknown as { textContent: string }).textContent);
  fireEvent.click(cell(name));
  return labels;
};
/** Waits until the cell's list has loaded and no save is in flight. */
const ready = (name: string) => waitFor(() => assert.ok(attr(cell(name), "aria-disabled") !== "true"));
function pick(name: string, choice: string) {
  fireEvent.click(cell(name));
  fireEvent.click(screen.getByRole("menuitemradio", { name: choice }));
}
const rowNames = () => screen.getAllByRole("button", { name: /model:/ }).map((b) => attr(b, "aria-label")!.replace(/ model:.*/, ""));
const EMPTY = { defaultModels: {}, defaultEfforts: {}, defaultModes: {} };

test("make default saves the default provider and moves the default pill to that row, which has no link", async () => {
  const { saves } = renderScreen(hostSettingsSchema.parse({ sessions: { defaultProvider: "claude" } }));
  await screen.findByText("default");
  assert.ok(!screen.queryByRole("button", { name: "Make Claude the default provider" }));
  fireEvent.click(screen.getByRole("button", { name: "Make Codex the default provider" }));
  await waitFor(() => assert.deepEqual(saves, [{ sessions: { ...EMPTY, defaultProvider: "codex" } }]));
  await waitFor(() => assert.ok(screen.getByRole("button", { name: "Make Claude the default provider" })));
  assert.ok(!screen.queryByRole("button", { name: "Make Codex the default provider" }));
  assert.equal(screen.getAllByText("default").length, 1);
});

test("with no default provider saved, every row offers make default", async () => {
  renderScreen();
  assert.ok(await screen.findByRole("button", { name: "Make Claude the default provider" }));
  assert.ok(screen.getByRole("button", { name: "Make Codex the default provider" }));
  assert.ok(!screen.queryByText("default"));
});

test("changing a provider's mode cell saves that mode, and changing its model clears its effort", async () => {
  const saved = hostSettingsSchema.parse({ sessions: { defaultEfforts: { claude: "high" } } });
  const { saves } = renderScreen(saved);
  await waitFor(() => assert.ok(shows("Claude mode", "Provider default")));
  pick("Claude mode", "Auto");
  await waitFor(() => assert.deepEqual(saves[0], { sessions: { ...EMPTY, defaultEfforts: { claude: "high" }, defaultModes: { claude: "auto" } } }));
  await waitFor(() => assert.ok(shows("Claude mode", "Auto")));
  pick("Claude model", "Opus");
  await waitFor(() => assert.deepEqual(saves[1], { sessions: { ...EMPTY, defaultModels: { claude: "opus" }, defaultModes: { claude: "auto" } } }));
});

test("the table has a row per ready provider in Paseo's order under its label, then saved-only providers, and none for one still being discovered", async () => {
  const saved = hostSettingsSchema.parse({ sessions: { defaultModels: { pi: "pi-1" } } });
  const { calls } = renderScreen(saved, { providers: [provider("opencode", "OpenCode"), provider("claude", "Claude"), { ...provider("copilot", "Copilot"), status: "loading" }], error: null });
  await waitFor(() => assert.deepEqual(rowNames(), ["OpenCode", "Claude"]));
  assert.ok(screen.getByText("pi"), "a saved-only provider Paseo doesn't list gets a row, without selects");
  assert.ok(screen.getByText("Provider"));
  assert.ok(!screen.queryByText("Copilot"));
  assert.ok(!calls.some((c) => (c.input as { provider?: string }).provider === "copilot"));
});

const UNATTENDED = "Steps run unattended. In a mode that asks for permission they wait for you in Needs you; pick a mode to choose how much they may do alone.";

test("the mode's default option names the provider's own default mode", async () => {
  renderScreen(undefined, { providers: [provider("claude", "Claude", { id: "ask", label: "Ask" })], error: null });
  await waitFor(() => assert.ok(shows("Claude mode", "Provider default (Ask)")));
  assert.deepEqual(choices("Claude mode"), ["Provider default (Ask)", "Auto"]);
});

test("without a default mode from Paseo, the mode's default reads Provider default", async () => {
  renderScreen(hostSettingsSchema.parse({ sessions: { defaultModes: { claude: "auto" } } }), { providers: [provider("claude", "Claude")], error: null });
  await waitFor(() => assert.ok(shows("Claude mode", "Auto")));
  assert.deepEqual(choices("Claude mode"), ["Provider default", "Auto"]);
});

test("in the compact layout each provider is a block with the same cells, which save the same way", async () => {
  const { saves } = renderScreen(undefined, undefined, { compact: true });
  await waitFor(() => assert.ok(shows("Codex mode", "Provider default")));
  assert.ok(!screen.queryByText("Provider"), "no table header");
  assert.ok(cell("Codex model") && cell("Codex effort"));
  pick("Codex mode", "Auto");
  await waitFor(() => assert.deepEqual(saves, [{ sessions: { ...EMPTY, defaultModes: { codex: "auto" } } }]));
});

test("a provider list that can't be read shows its error at the top of the card, and keeps the saved providers' rows", async () => {
  renderScreen(hostSettingsSchema.parse({ sessions: { defaultProvider: "codex" } }), { providers: [], error: "daemon too old" });
  assert.ok(await screen.findByText("Couldn't list Paseo's providers: daemon too old"));
  await waitFor(() => assert.deepEqual(rowNames(), ["codex"]));
});

test("while a save is in flight the cells are disabled, and a failed save shows at the top of the card", async () => {
  let fail!: (e: Error) => void;
  renderScreen(undefined, undefined, { save: () => new Promise<never>((_, reject) => (fail = reject)) });
  await ready("Claude mode");
  pick("Claude mode", "Auto");
  await waitFor(() => assert.ok(attr(cell("Claude model"), "aria-disabled") === "true"));
  fail(new Error("disk full"));
  assert.ok(await screen.findByText("disk full"));
  await waitFor(() => assert.ok(attr(cell("Claude model"), "aria-disabled") !== "true"));
});

test("the delete-branch switch saves only the merge settings", async () => {
  const { saves } = renderScreen();
  const toggle = await screen.findByLabelText("Delete the branch after merging");
  assert.ok(attr(toggle, "aria-checked") === "true");
  fireEvent.click(toggle);
  await waitFor(() => assert.equal(saves.length, 1));
  assert.deepEqual(saves[0], { merge: { deleteBranch: false } });
});

test("a stale saved model shows Provider default with an amber line, and Clear removes only the model, keeping the effort", async () => {
  const { saves } = renderScreen(hostSettingsSchema.parse({ sessions: { defaultModels: { claude: "sonnet-3" }, defaultEfforts: { claude: "high" }, defaultModes: { claude: "auto" } } }));
  assert.ok(await screen.findByText('Saved model "sonnet-3" is no longer offered; the provider default applies.'));
  assert.ok(shows("Claude model", "Provider default"));
  fireEvent.click(screen.getByRole("button", { name: "Clear Claude's saved model" }));
  await waitFor(() => assert.deepEqual(saves, [{ sessions: { ...EMPTY, defaultEfforts: { claude: "high" }, defaultModes: { claude: "auto" } } }]));
  await waitFor(() => assert.ok(!screen.queryByText(/Saved model "sonnet-3"/)));
});

test("a stale mode and a stale effort each get their own line and Clear", async () => {
  const saved = hostSettingsSchema.parse({ sessions: { defaultModes: { claude: "yolo" }, defaultEfforts: { claude: "max" } } });
  const { saves } = renderScreen(saved, undefined, { modes: (p) => (p === "claude" ? { staleDefaultModeId: "yolo" } : {}) });
  assert.ok(await screen.findByText('Saved mode "yolo" is no longer offered; the provider default applies.'));
  assert.ok(await screen.findByText(`Saved effort "max" isn't offered by Opus; the model's default applies.`));
  assert.ok(shows("Claude mode", "Provider default") && shows("Claude effort", "Model default"));
  fireEvent.click(screen.getByRole("button", { name: "Clear Claude's saved effort" }));
  await waitFor(() => assert.deepEqual(saves[0], { sessions: { ...EMPTY, defaultModes: { claude: "yolo" } } }));
  await ready("Claude mode");
  fireEvent.click(screen.getByRole("button", { name: "Clear Claude's saved mode" }));
  await waitFor(() => assert.deepEqual(saves[1], { sessions: EMPTY }));
});

test("picking an offered mode over a stale one removes the stale line and its Clear", async () => {
  const { saves } = renderScreen(hostSettingsSchema.parse({ sessions: { defaultModes: { claude: "yolo" } } }), undefined, { modes: (p) => (p === "claude" ? { staleDefaultModeId: "yolo" } : {}) });
  assert.ok(await screen.findByText('Saved mode "yolo" is no longer offered; the provider default applies.'));
  await ready("Claude mode");
  pick("Claude mode", "Auto");
  await waitFor(() => assert.deepEqual(saves[0], { sessions: { ...EMPTY, defaultModes: { claude: "auto" } } }));
  await waitFor(() => assert.ok(!screen.queryByText(/Saved mode "yolo"/)));
  assert.ok(!screen.queryByRole("button", { name: "Clear Claude's saved mode" }));
});

test("a provider Paseo lists as unavailable has no selects and fetches no lists, and its Clear removes all its saved values", async () => {
  const saved = hostSettingsSchema.parse({ sessions: { defaultProvider: "claude", defaultModels: { pi: "pi-1" }, defaultModes: { pi: "auto", claude: "auto" }, defaultEfforts: { pi: "high" } } });
  const { saves, calls } = renderScreen(saved, { providers: [provider("claude", "Claude"), { ...provider("pi", "Pi"), status: "unavailable" }], error: null });
  assert.ok(await screen.findByText("Paseo no longer offers pi; its saved values are ignored."));
  assert.ok(!screen.queryByRole("button", { name: /^pi model/ }));
  assert.ok(!screen.queryByRole("button", { name: "Make pi the default provider" }));
  assert.ok(!calls.some((c) => (c.input as { provider?: string }).provider === "pi"));
  fireEvent.click(screen.getByRole("button", { name: "Clear pi's saved values" }));
  await waitFor(() => assert.deepEqual(saves, [{ sessions: { defaultProvider: "claude", defaultModels: {}, defaultEfforts: {}, defaultModes: { claude: "auto" } } }]));
  await waitFor(() => assert.ok(!screen.queryByText("pi")));
});

test("an unavailable default provider keeps its default pill and line, with no Clear, until another row is made the default", async () => {
  const { saves } = renderScreen(hostSettingsSchema.parse({ sessions: { defaultProvider: "gemini" } }));
  const line = "Paseo doesn't offer gemini, so sessions start on the first available provider. Make another provider the default.";
  assert.ok(await screen.findByText(line));
  assert.ok(screen.getByText("default"));
  assert.ok(!screen.queryByRole("button", { name: /^Clear/ }));
  fireEvent.click(screen.getByRole("button", { name: "Make Codex the default provider" }));
  await waitFor(() => assert.deepEqual(saves, [{ sessions: { ...EMPTY, defaultProvider: "codex" } }]));
  await waitFor(() => assert.ok(!screen.queryByText(line)));
});

test("the unattended line shows under a provider until it has a saved mode", async () => {
  const { saves } = renderScreen(undefined, { providers: [provider("claude", "Claude")], error: null });
  assert.ok(await screen.findByText(UNATTENDED));
  await ready("Claude mode");
  pick("Claude mode", "Auto");
  await waitFor(() => assert.equal(saves.length, 1));
  await waitFor(() => assert.ok(!screen.queryByText(UNATTENDED)));
});

test("a provider whose models or modes can't be listed gets an amber line under its row", async () => {
  renderScreen(undefined, undefined, { models: (p) => (p === "codex" ? { models: [], error: "codex not signed in" } : {}), modes: (p) => (p === "claude" ? { modes: [], error: "timed out" } : {}) });
  assert.ok(await screen.findByText("Couldn't list models: codex not signed in"));
  assert.ok(await screen.findByText("Couldn't list modes: timed out"));
});

test("opened while Paseo is still discovering providers, the table says so and reads the list again until they're ready", async () => {
  let reads = 0;
  renderScreen(hostSettingsSchema.parse({}), () =>
    reads++ < 1 ? { providers: [{ ...provider("claude", "Claude"), status: "loading" }], error: null } : { providers: [provider("claude", "Claude")], error: null },
  );
  assert.ok(await screen.findByText("Checking providers…"));
  // Interval reads only run while the page is focused.
  act(() => focusManager.setFocused(true));
  await waitFor(() => assert.ok(!screen.queryByText("Checking providers…")), { timeout: 4000 });
  assert.ok(cell("Claude model"));
});
