import { test } from "node:test";
import assert from "node:assert/strict";
import { availableProviders, branchSlug, composerDefaults, stepChoices, paseoCli, paseoGateway, sessionModels } from "../server/sessions.ts";
import { agentLevels } from "../server/agent-choice.ts";
import type { AgentSettings } from "../shared/agent-settings.ts";
import { BUILTIN_TRACKS } from "./fixtures/templates.ts";

type Gateway = ReturnType<typeof paseoGateway>;
type ModesResult = { modes?: { id: string; label: string }[] | null; error?: string | null };

type SavedSettings = { defaultModes: Record<string, string>; defaultProvider?: string; defaultModels?: Record<string, string>; defaultEfforts?: Record<string, string> };

type SnapshotEntry = { provider: string; status: string; enabled: boolean; label?: string; modes?: { id: string; label: string }[]; defaultModeId?: string | null };
const CLAUDE_AND_CODEX: SnapshotEntry[] = [
  { provider: "claude", status: "ready", enabled: true, label: "Claude" },
  { provider: "codex", status: "ready", enabled: true, label: "Codex" },
];

/**
 * A Paseo that lists `modes` for every provider, Claude's and Codex's models, and records each agent it
 * creates. Its provider snapshot is `snapshot`, Claude alone unless given, so nothing asks for a provider choice.
 */
function gatewaySetup({
  defaultModes,
  modes,
  saved,
  snapshot = CLAUDE_AND_CODEX.slice(0, 1),
}: {
  defaultModes: Record<string, string>;
  modes: ModesResult | Error;
  saved?: Omit<SavedSettings, "defaultModes">;
  snapshot?: SnapshotEntry[];
}) {
  const created: { config: { provider: string; modeId?: string; thinkingOptionId?: string }; worktree?: { newBranch?: string } }[] = [];
  const listed: string[] = [];
  const paseo = {
    providers: {
      snapshot: async () => ({ entries: snapshot }),
      listModes: async (provider: string) => {
        listed.push(provider);
        if (modes instanceof Error) throw modes;
        return modes;
      },
      listModels: async (provider: string) => ({
        models:
          provider === "codex"
            ? [{ id: "gpt-5", label: "GPT-5", isDefault: true, thinkingOptions: [{ id: "low", label: "Low" }] }, { id: "gpt-5-mini", label: "GPT-5 mini" }]
            : [{ id: "opus", label: "Opus", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] }, { id: "haiku", label: "Haiku" }],
        error: null,
      }),
    },
    agents: {
      create: async (input: (typeof created)[number]) => {
        created.push(input);
        return { id: "a1", workspaceId: "wks_1", cwd: "/repo/.worktrees/x" };
      },
    },
  } as unknown as Parameters<typeof paseoGateway>[0];
  const settings = { read: () => ({ sessions: { defaultModels: {}, defaultEfforts: {}, ...saved, defaultModes }, merge: { deleteBranch: true }, leads: {} }) };
  const logs: string[] = [];
  const gateway = paseoGateway(paseo, { mcpServers: {}, toolPolicy: { preapproved: [] } }, settings, (msg) => logs.push(msg));
  const create = (pick?: AgentSettings, own?: AgentSettings) =>
    gateway.createAgent({
      task: { id: "tsk_1", key: "FEAT-1", title: "Playlist import", projectPath: "/repo", workspaceId: null },
      track: BUILTIN_TRACKS[0]!,
      step: BUILTIN_TRACKS[0]!.steps[1]!,
      agent: agentLevels({ pick, models: null, step: { id: "build", name: "Build", agentSettings: own } }),
      title: "Playlist import · Define",
      prompt: "Go",
    } as unknown as Parameters<Gateway["createAgent"]>[0]);
  return { created, listed, logs, create };
}

test("with nothing saved and only Codex available, the agent starts on Codex in its own default mode", async () => {
  const { created, create } = gatewaySetup({ defaultModes: {}, modes: offered, snapshot: [{ provider: "codex", status: "ready", enabled: true }] });
  await create();
  assert.equal(created[0]!.config.provider, "codex/gpt-5");
  assert.equal(created[0]!.config.modeId, undefined);
});

test("an unattended start with several providers and none saved notes which one it used and where to choose", async () => {
  const { created, create } = gatewaySetup({ defaultModes: {}, modes: offered, snapshot: CLAUDE_AND_CODEX });
  const result = await create();
  assert.equal(created[0]!.config.provider, "claude/opus");
  assert.match(result.note ?? "", /No default provider is saved, so this started on Claude, the first available\. Choose a default provider in Multitrack's settings\./);
});

/** A Paseo whose provider snapshot answers `entries`, or throws them. */
const snapshotPaseo = (entries: SnapshotEntry[] | Error) =>
  ({
    providers: {
      snapshot: async () => {
        if (entries instanceof Error) throw entries;
        return { entries };
      },
    },
  }) as unknown as Parameters<typeof availableProviders>[0];

test("the available providers are the enabled ones not in error or unavailable, loading included, in Paseo's order", async () => {
  const result = await availableProviders(
    snapshotPaseo([
      { provider: "opencode", status: "loading", enabled: true, label: "OpenCode" },
      { provider: "claude", status: "ready", enabled: true, label: "Claude" },
      { provider: "codex", status: "ready", enabled: false, label: "Codex" },
      { provider: "copilot", status: "error", enabled: true },
      { provider: "pi", status: "unavailable", enabled: true },
    ]),
  );
  assert.deepEqual(result, {
    providers: [
      { id: "opencode", label: "OpenCode", status: "loading", defaultMode: null },
      { id: "claude", label: "Claude", status: "ready", defaultMode: null },
    ],
    error: null,
  });
});

test("a provider without a label goes by its id, and its default mode is labelled from its modes", async () => {
  const result = await availableProviders(
    snapshotPaseo([
      { provider: "mine", status: "ready", enabled: true, modes: [{ id: "ask", label: "Ask" }], defaultModeId: "ask" },
      { provider: "other", status: "ready", enabled: true, defaultModeId: "full" },
    ]),
  );
  assert.deepEqual(result.providers, [
    { id: "mine", label: "mine", status: "ready", defaultMode: { id: "ask", label: "Ask" } },
    { id: "other", label: "other", status: "ready", defaultMode: { id: "full", label: "full" } },
  ]);
});

test("a default mode whose label is a URL rather than a name goes by its id", async () => {
  const url = "https://agentclientprotocol.com/protocol/session-modes#agent";
  const result = await availableProviders(snapshotPaseo([{ provider: "copilot", status: "ready", enabled: true, modes: [{ id: "agent", label: url }], defaultModeId: "agent" }]));
  assert.deepEqual(result.providers[0]!.defaultMode, { id: "agent", label: "agent" });
});

test("a snapshot that can't be read gives no providers and the error", async () => {
  assert.deepEqual(await availableProviders(snapshotPaseo(new Error("daemon too old"))), { providers: [], error: "daemon too old" });
});

const offered = { modes: [{ id: "default", label: "Default" }, { id: "acceptEdits", label: "Accept edits" }], error: null };

test("the saved default mode applies without a note while the provider offers it", async () => {
  const { created, listed, logs, create } = gatewaySetup({ defaultModes: { claude: "acceptEdits" }, modes: offered });
  const result = await create();
  assert.equal(created[0]!.config.modeId, "acceptEdits");
  assert.deepEqual(listed, ["claude"]);
  assert.equal(result.note, undefined);
  assert.deepEqual(logs, []);
});

test("a default the provider no longer offers is dropped, with a note on the card", async () => {
  const { created, logs, create } = gatewaySetup({ defaultModes: { claude: "yolo" }, modes: offered });
  const result = await create();
  assert.equal(created[0]!.config.modeId, undefined);
  assert.equal(result.note, `The default mode "yolo" isn't offered by claude any more; started in its own default.`);
  assert.deepEqual(logs, [result.note]);
});

test("a default that can't be checked is dropped, and the note says why", async () => {
  for (const modes of [{ modes: null, error: "provider offline" }, new Error("provider offline")]) {
    const { created, create } = gatewaySetup({ defaultModes: { claude: "acceptEdits" }, modes });
    const result = await create();
    assert.equal(created[0]!.config.modeId, undefined);
    assert.equal(result.note, `Couldn't check the default mode "acceptEdits" (provider offline); started in claude's own default.`);
  }
});

test("a picked mode wins over the default, once the provider offers it", async () => {
  const { created, create } = gatewaySetup({ defaultModes: { claude: "yolo" }, modes: { modes: [{ id: "plan", label: "Plan" }], error: null } });
  const result = await create({ mode: "plan" });
  assert.equal(created[0]!.config.modeId, "plan");
  assert.equal(result.note, undefined, "the stale default is never reached");
});

test("no saved default starts in the provider's default without a note", async () => {
  const { created, listed, create } = gatewaySetup({ defaultModes: {}, modes: offered });
  const result = await create();
  assert.equal(created[0]!.config.modeId, undefined);
  assert.equal(created[0]!.config.provider, "claude/opus");
  assert.deepEqual(listed, []);
  assert.equal(result.note, undefined);
});

test("the session defaults choose provider, model, mode and effort, and the gateway reports what it used", async () => {
  const codexModes = { modes: [{ id: "full", label: "Full" }], error: null };
  const { created, create } = gatewaySetup({ defaultModes: { codex: "full" }, modes: codexModes, snapshot: CLAUDE_AND_CODEX, saved: { defaultProvider: "codex", defaultModels: { codex: "gpt-5" }, defaultEfforts: { codex: "low" } } });
  const result = await create();
  assert.equal(created[0]!.config.provider, "codex/gpt-5");
  assert.equal(created[0]!.config.modeId, "full");
  assert.equal(created[0]!.config.thinkingOptionId, "low");
  assert.equal(result.provider, "codex/gpt-5");
});

test("a pick of Claude on a step set to Codex starts on Claude's default model", async () => {
  const { created, create } = gatewaySetup({ defaultModes: {}, modes: offered, saved: { defaultModels: { claude: "haiku" } } });
  await create({ provider: "claude" }, { provider: "codex", model: "gpt-5-mini" });
  assert.equal(created[0]!.config.provider, "claude/haiku");
});

test("a task's branch starts with its key, then the title", () => {
  assert.equal(branchSlug("Playlist import: retry on 429!", "FEAT-12"), "feat-12-playlist-import-retry-on-429");
  assert.equal(branchSlug("¿?", "BUG-3"), "bug-3-task");
});

test("a new worktree branches off as task/<key>-<title>", async () => {
  const { created, create } = gatewaySetup({ defaultModes: {}, modes: offered });
  await create();
  assert.equal(created[0]!.worktree?.newBranch, "task/feat-1-playlist-import");
});

test("a picked effort becomes the agent's thinking option; without one the config leaves it out", async () => {
  const { created, create } = gatewaySetup({ defaultModes: {}, modes: offered });
  await create({ effort: "high" });
  await create();
  assert.equal(created[0]!.config.thinkingOptionId, "high");
  assert.ok(!("thinkingOptionId" in created[1]!.config));
});

type ModelsResult = { models?: Record<string, unknown>[] | null; error?: string | null };

/** A Paseo whose `listModels` answers `result` (or throws it), recording the providers asked for. */
function modelsPaseo(result: ModelsResult | Error) {
  const listed: string[] = [];
  const paseo = {
    providers: {
      listModels: async (provider: string) => {
        listed.push(provider);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  } as unknown as Parameters<typeof sessionModels>[0];
  return { paseo, listed };
}

const claudeModels = [
  { id: "opus-x", label: "Opus X", isDefault: false },
  { id: "sonnet-y", label: "Sonnet Y", isDefault: true },
  { id: "retired", label: "Retired", isSelectable: false },
];

test("a provider string naming a model makes that model the default, listed under the bare provider", async () => {
  const { paseo, listed } = modelsPaseo({ models: claudeModels, error: null });
  const result = await sessionModels(paseo, "claude/opus-x");
  assert.deepEqual(listed, ["claude"]);
  assert.equal(result.provider, "claude");
  assert.equal(result.defaultModelId, "opus-x");
  assert.equal(result.error, null);
});

test("a bare provider defaults to Paseo's default model", async () => {
  const { paseo } = modelsPaseo({ models: claudeModels, error: null });
  assert.equal((await sessionModels(paseo, "claude")).defaultModelId, "sonnet-y");
});

test("without a Paseo default, the first selectable model is the default; unselectable models are dropped", async () => {
  const { paseo } = modelsPaseo({ models: [{ id: "retired", label: "Retired", isSelectable: false }, { id: "opus-x", label: "Opus X" }], error: null });
  const result = await sessionModels(paseo, "claude");
  assert.equal(result.defaultModelId, "opus-x");
  assert.deepEqual(result.models.map((m) => m.id), ["opus-x"]);
});

test("an unselectable Paseo default is skipped", async () => {
  const { paseo } = modelsPaseo({ models: [{ id: "retired", label: "Retired", isDefault: true, isSelectable: false }, { id: "opus-x", label: "Opus X" }], error: null });
  assert.equal((await sessionModels(paseo, "claude")).defaultModelId, "opus-x");
});

test("models that can't be listed come back empty, with the error", async () => {
  for (const answer of [{ models: null, error: "provider offline" }, new Error("provider offline")]) {
    const { paseo } = modelsPaseo(answer);
    const result = await sessionModels(paseo, "claude");
    assert.deepEqual(result.models, []);
    assert.equal(result.defaultModelId, null);
    assert.equal(result.error, "provider offline");
  }
});

test("each model carries its thinking options and their default", async () => {
  const { paseo } = modelsPaseo({
    models: [
      {
        id: "opus-x",
        label: "Opus X",
        description: "Smart",
        isDefault: true,
        thinkingOptions: [{ id: "low", label: "Low", isDefault: false }, { id: "high", label: "High", description: "Thinks hard" }],
        defaultThinkingOptionId: "low",
      },
      { id: "haiku", label: "Haiku" },
    ],
    error: null,
  });
  const result = await sessionModels(paseo, "claude");
  assert.deepEqual(result.models, [
    { id: "opus-x", label: "Opus X", description: "Smart", thinking: [{ id: "low", label: "Low" }, { id: "high", label: "High", description: "Thinks hard" }], defaultThinkingId: "low" },
    { id: "haiku", label: "Haiku", thinking: [], defaultThinkingId: null },
  ]);
});

test("the composer's defaults are what a start without a pick would use, each model with the effort it would get", async () => {
  const paseo = {
    providers: {
      listModels: async () => ({
        models: [
          { id: "opus", label: "Opus", isDefault: true, thinkingOptions: [{ id: "low", label: "Low" }, { id: "high", label: "High" }], defaultThinkingOptionId: "low" },
          { id: "haiku", label: "Haiku", thinkingOptions: [{ id: "low", label: "Low" }], defaultThinkingOptionId: "low" },
        ],
        error: null,
      }),
      listModes: async () => ({ modes: [{ id: "auto", label: "Auto" }, { id: "plan", label: "Plan" }], error: null }),
    },
  } as unknown as Parameters<typeof composerDefaults>[0];
  const defaults = { defaultModels: { claude: "haiku" }, defaultModes: { claude: "yolo" }, defaultEfforts: { claude: "high" } };
  const result = await composerDefaults(paseo, { stack: [{ from: "own", settings: { provider: "claude", mode: "plan" } }], defaults });
  assert.equal(result.provider, "claude");
  assert.equal(result.defaultModelId, "haiku");
  assert.equal(result.defaultModeId, "plan");
  assert.equal(result.staleDefaultModeId, "yolo");
  assert.deepEqual(result.models.map((m) => [m.id, m.defaultThinkingId]), [["opus", "high"], ["haiku", "low"]]);
});

test("each step's choice comes from its own stack, with one model listing per provider; the composer's defaults include the task's", async () => {
  const listed: string[] = [];
  const paseo = {
    providers: {
      snapshot: async () => ({ entries: [{ provider: "claude", label: "Claude", enabled: true, status: "ready" }, { provider: "codex", label: "Codex", enabled: true, status: "ready" }] }),
      listModels: async (provider: string) => {
        listed.push(provider);
        const ids = provider === "claude" ? ["sonnet", "opus"] : ["gpt-5"];
        return { models: ids.map((id, i) => ({ id, label: id, isDefault: i === 0 })), error: null };
      },
      listModes: async () => ({ modes: [{ id: "auto", label: "Auto" }], error: null }),
    },
  } as unknown as Parameters<typeof stepChoices>[0];
  const task = { from: "task" as const, settings: { provider: "claude", model: "opus" } };
  const uses = await stepChoices(paseo, { build: [task], review: [{ from: "step", step: "Review", settings: { provider: "codex" } }, task] }, null);
  assert.deepEqual(uses, { build: { provider: "claude", model: "opus" }, review: { provider: "codex", model: "gpt-5" } });
  assert.deepEqual(listed.sort(), ["claude", "codex"]);
  assert.equal((await composerDefaults(paseo, { stack: [task, { from: "own", settings: { provider: "claude", model: "sonnet" } }], defaults: null })).defaultModelId, "opus");
});

test("the Paseo CLI: PASEO_CLI, then PASEO_BIN, then paseo on the PATH, then the macOS app's", () => {
  const app = "/Applications/Paseo.app/Contents/Resources/bin/paseo";
  const has = (...paths: string[]) => (path: string) => paths.includes(path);
  assert.equal(paseoCli({ PASEO_CLI: "/a/paseo", PASEO_BIN: "/b/paseo" }, has()), "/a/paseo");
  assert.equal(paseoCli({ PASEO_BIN: "/b/paseo" }, has()), "/b/paseo");
  assert.equal(paseoCli({ PATH: "/usr/bin:/opt/bin" }, has("/opt/bin/paseo", app)), "paseo");
  assert.equal(paseoCli({ PATH: "/usr/bin" }, has(app)), app);
  assert.equal(paseoCli({ PATH: "/usr/bin" }, has()), "paseo", "nowhere: the bare name, whose ENOENT says what's missing");
});

type ArchiveCall = { workspaceId: string; options?: unknown };
type ArchiveAnswer = { archivedAt: string | null; error: string | null; warnings?: { message: string; plugin?: { id: string; name: string } }[] };

/** A Paseo whose workspace archive answers `answers` in turn, recording each call's arguments. */
function archiveSetup(...answers: ArchiveAnswer[]) {
  const calls: ArchiveCall[] = [];
  const paseo = {
    workspaces: {
      archive: async (workspaceId: string, ...rest: unknown[]) => {
        calls.push(rest.length ? { workspaceId, options: rest[0] } : { workspaceId });
        return { requestId: "r", workspaceId, ...(answers.shift() ?? { archivedAt: "2026-12-21T00:00:00.000Z", error: null }) };
      },
    },
  } as unknown as Parameters<typeof paseoGateway>[0];
  const settings = { read: () => ({ sessions: { defaultModels: {}, defaultEfforts: {}, defaultModes: {} }, merge: { deleteBranch: true }, leads: {} }) };
  return { calls, gateway: paseoGateway(paseo, { mcpServers: {}, toolPolicy: { preapproved: [] } }, settings) };
}

const refused: ArchiveAnswer = {
  archivedAt: null,
  error: "1 agent is still running and will be stopped. (+1 more warning)",
  warnings: [{ message: "1 agent is still running and will be stopped." }, { message: "Unsaved canvas.", plugin: { id: "design-canvas", name: "Design canvas" } }],
};

test("an ordinary archive sends no options, so it works on Paseo before 0.22 too", async () => {
  const { calls, gateway } = archiveSetup();
  assert.deepEqual(await gateway.archiveWorkspace("wks_1", { force: false }), { error: null });
  assert.deepEqual(calls, [{ workspaceId: "wks_1" }]);
});

test("Paseo refusing an ordinary archive with warnings is a failure that lists every warning, and nothing is forced", async () => {
  const { calls, gateway } = archiveSetup(refused);
  assert.deepEqual(await gateway.archiveWorkspace("wks_1", { force: false }), {
    error: "Paseo didn't archive the workspace: 1 agent is still running and will be stopped. Design canvas: Unsaved canvas.",
  });
  assert.deepEqual(calls, [{ workspaceId: "wks_1" }]);
});

test("a forced cleanup Paseo refused with warnings is sent again with force", async () => {
  const { calls, gateway } = archiveSetup(refused);
  assert.deepEqual(await gateway.archiveWorkspace("wks_1", { force: true }), { error: null });
  assert.deepEqual(calls, [{ workspaceId: "wks_1" }, { workspaceId: "wks_1", options: { force: true } }]);
});

test("a forced cleanup isn't sent again when Paseo gave no warnings (before 0.22, or an error of its own)", async () => {
  const { calls, gateway } = archiveSetup({ archivedAt: null, error: "worktree is locked" });
  assert.deepEqual(await gateway.archiveWorkspace("wks_1", { force: true }), { error: "worktree is locked" });
  assert.deepEqual(calls, [{ workspaceId: "wks_1" }]);
});

test("a forced archive Paseo still refuses reports its warnings", async () => {
  const { gateway } = archiveSetup(refused, refused);
  assert.match((await gateway.archiveWorkspace("wks_1", { force: true })).error ?? "", /^Paseo didn't archive the workspace: 1 agent is still running/);
});
