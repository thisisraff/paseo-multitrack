import { test } from "node:test";
import assert from "node:assert/strict";
import { agentLevels, chooseAgent as choose, type ProviderCatalog, type SessionDefaults } from "../server/agent-choice.ts";
import type { AgentSettings } from "../shared/agent-settings.ts";
import type { ModelInfo } from "../server/sessions.ts";

const model = (id: string, efforts: string[] = [], defaultThinkingId: string | null = null): ModelInfo => ({
  id,
  label: id,
  thinking: efforts.map((e) => ({ id: e, label: e })),
  defaultThinkingId,
});

/**
 * A Paseo with Claude (default sonnet) and Codex (default gpt-5); `broken` providers can't be listed.
 * `available` is the snapshot's available providers in Paseo's order; `providersBroken` fails it.
 */
function catalog(
  options: { broken?: string[]; modesBroken?: boolean; available?: string[]; loading?: string[]; providersBroken?: boolean } = {},
): ProviderCatalog & { modeLists: string[]; modelLists: string[] } {
  const models: Record<string, ModelInfo[]> = {
    claude: [model("opus", ["low", "high", "xhigh"]), model("sonnet", ["low", "high"]), model("haiku")],
    codex: [model("gpt-5", ["low", "high"]), model("gpt-5-mini", ["low"])],
  };
  const defaults: Record<string, string> = { claude: "sonnet", codex: "gpt-5" };
  const modes: Record<string, string[]> = { claude: ["default", "auto", "plan"], codex: ["auto-review", "full"] };
  const modeLists: string[] = [];
  const modelLists: string[] = [];
  return {
    modeLists,
    modelLists,
    async providers() {
      if (options.providersBroken) return { providers: [], error: "snapshot offline" };
      const ids = options.available ?? ["claude", "codex"];
      const label = (id: string) => id[0]!.toUpperCase() + id.slice(1);
      return { providers: ids.map((id) => ({ id, label: label(id), status: options.loading?.includes(id) ? ("loading" as const) : ("ready" as const), defaultMode: null })), error: null };
    },
    async models(provider) {
      modelLists.push(provider);
      if (options.broken?.includes(provider) || !models[provider]) return { models: [], defaultModelId: null, error: "provider offline" };
      return { models: models[provider]!, defaultModelId: defaults[provider]!, error: null };
    },
    async modes(provider) {
      modeLists.push(provider);
      if (options.modesBroken) return { modes: null, error: "modes offline" };
      return { modes: (modes[provider] ?? []).map((id) => ({ id, label: id })), error: null };
    },
  };
}

/** A step agent's choice with only a pick and its own settings set. */
const chooseAgent = ({ pick, own, defaults }: { pick?: AgentSettings; own?: AgentSettings; defaults: SessionDefaults | null }, cat: ProviderCatalog) =>
  choose({ stack: agentLevels({ pick, models: null, step: { id: "build", name: "Build", agentSettings: own } }), defaults }, cat);

const defaults = (d: Partial<SessionDefaults> = {}): SessionDefaults => ({ defaultModels: {}, defaultModes: {}, defaultEfforts: {}, ...d });

const UNCHOSEN = (label: string) => `No default provider is saved, so this started on ${label}, the first available. Choose a default provider in Multitrack's settings.`;

test("nothing set with one provider available starts on it with its default model, no mode, no effort and no note", async () => {
  assert.deepEqual(await chooseAgent({ defaults: null }, catalog({ available: ["codex"] })), { provider: "codex", model: "gpt-5", notes: [] });
});

test("nothing set with several providers available starts on Paseo's first and notes that no default is saved", async () => {
  const choice = await chooseAgent({ defaults: null }, catalog({ available: ["codex", "claude"] }));
  assert.deepEqual(choice, { provider: "codex", model: "gpt-5", notes: [UNCHOSEN("Codex")] });
});

test("a provider still loading doesn't count towards the no-default note", async () => {
  assert.deepEqual(await chooseAgent({ defaults: null }, catalog({ loading: ["codex"] })), { provider: "claude", model: "sonnet", notes: [] });
});

test("a step's own provider, a pick or a saved default provider leaves no no-default note", async () => {
  for (const levels of [{ own: { provider: "codex" } }, { pick: { provider: "codex" } }, { defaults: defaults({ defaultProvider: "codex" }) }]) {
    assert.deepEqual(await chooseAgent({ defaults: null, ...levels }, catalog()), { provider: "codex", model: "gpt-5", notes: [] });
  }
});

test("without Claude available, nothing set starts on the next available provider and never lists Claude", async () => {
  const cat = catalog({ available: ["codex"] });
  assert.deepEqual(await chooseAgent({ defaults: null }, cat), { provider: "codex", model: "gpt-5", notes: [] });
  assert.deepEqual(cat.modelLists, ["codex"]);
});

test("the first available provider that can't be listed falls to the next, with a note", async () => {
  const choice = await chooseAgent({ defaults: null }, catalog({ broken: ["claude"] }));
  assert.equal(choice.provider, "codex");
  assert.deepEqual(choice.notes, [`Couldn't list claude's models (provider offline); started on codex instead.`, UNCHOSEN("Codex")]);
});

test("a saved default provider that isn't available is skipped without listing it, with a note", async () => {
  const cat = catalog({ available: ["codex", "claude"] });
  const choice = await chooseAgent({ defaults: defaults({ defaultProvider: "gemini" }) }, cat);
  assert.equal(choice.provider, "codex");
  assert.deepEqual(choice.notes, [`gemini isn't available in Paseo; started on codex instead.`]);
  assert.deepEqual(cat.modelLists, ["codex"]);
});

test("an unreadable provider list still starts a saved provider, and with nothing saved fails naming why", async () => {
  const choice = await chooseAgent({ defaults: defaults({ defaultProvider: "codex" }) }, catalog({ providersBroken: true }));
  assert.deepEqual(choice, { provider: "codex", model: "gpt-5", notes: [] });
  await assert.rejects(chooseAgent({ defaults: null }, catalog({ providersBroken: true })), /snapshot offline/);
});

test("a provider both saved and available is listed once", async () => {
  const cat = catalog({ broken: ["codex"] });
  const choice = await chooseAgent({ defaults: defaults({ defaultProvider: "codex" }) }, cat);
  assert.equal(choice.provider, "claude");
  assert.deepEqual(cat.modelLists, ["codex", "claude"]);
});

test("each field takes the most specific level that sets it: pick, then own, then the session defaults", async () => {
  const levels = {
    pick: { mode: "plan" },
    own: { provider: "claude", model: "opus" },
    defaults: defaults({ defaultProvider: "codex", defaultModels: { claude: "haiku" }, defaultModes: { claude: "auto" }, defaultEfforts: { claude: "high" } }),
  };
  const choice = await chooseAgent(levels, catalog());
  assert.deepEqual(choice, { provider: "claude", model: "opus", mode: "plan", effort: "high", notes: [] });
});

test("the session defaults choose the provider, and that provider's model, mode and effort", async () => {
  const d = defaults({ defaultProvider: "codex", defaultModels: { codex: "gpt-5-mini", claude: "opus" }, defaultModes: { codex: "full" }, defaultEfforts: { codex: "low" } });
  assert.deepEqual(await chooseAgent({ defaults: d }, catalog()), { provider: "codex", model: "gpt-5-mini", mode: "full", effort: "low", notes: [] });
});

test("a pick of a provider beats the step's provider, and the step's model then doesn't apply", async () => {
  const d = defaults({ defaultModels: { claude: "haiku" } });
  const choice = await chooseAgent({ pick: { provider: "claude" }, own: { provider: "codex", model: "gpt-5-mini", mode: "full" }, defaults: d }, catalog());
  assert.deepEqual(choice, { provider: "claude", model: "haiku", notes: [] });
});

test("a picked mode without a provider applies to whichever provider is used", async () => {
  const choice = await chooseAgent({ pick: { mode: "full" }, own: { provider: "codex" }, defaults: null }, catalog());
  assert.deepEqual(choice, { provider: "codex", model: "gpt-5", mode: "full", notes: [] });
});

test("an effort applies only if the chosen model offers it, falling to the next level without a note", async () => {
  const d = defaults({ defaultEfforts: { claude: "high" } });
  const own = { provider: "claude", model: "sonnet", effort: "xhigh" };
  assert.deepEqual(await chooseAgent({ own, defaults: d }, catalog()), { provider: "claude", model: "sonnet", effort: "high", notes: [] });
  assert.deepEqual(await chooseAgent({ own: { ...own, model: "haiku" }, defaults: d }, catalog()), { provider: "claude", model: "haiku", notes: [] });
});

test("a stale model or mode is skipped with a note, and the next level applies", async () => {
  const d = defaults({ defaultModels: { claude: "opus" }, defaultModes: { claude: "yolo" } });
  const choice = await chooseAgent({ own: { provider: "claude", model: "claude-2", mode: "auto" }, defaults: d }, catalog());
  assert.equal(choice.model, "opus");
  assert.equal(choice.mode, "auto");
  assert.deepEqual(choice.notes, [`The model "claude-2" set for this step isn't offered by claude any more; skipped it.`]);
  const fromDefaults = await chooseAgent({ defaults: d }, catalog({ available: ["claude"] }));
  assert.equal(fromDefaults.mode, undefined);
  assert.deepEqual(fromDefaults.notes, [`The default mode "yolo" isn't offered by claude any more; started in its own default.`]);
});

test("a stale default model starts on the provider's own default model, with a note", async () => {
  const choice = await chooseAgent({ defaults: defaults({ defaultModels: { claude: "claude-2" } }) }, catalog({ available: ["claude"] }));
  assert.equal(choice.model, "sonnet");
  assert.deepEqual(choice.notes, [`The default model "claude-2" isn't offered by claude any more; started on its own default.`]);
});

test("modes that can't be listed skip every level that sets one, with a couldn't-check note", async () => {
  const choice = await chooseAgent({ pick: { mode: "plan" }, defaults: defaults({ defaultModes: { claude: "auto" } }) }, catalog({ modesBroken: true, available: ["claude"] }));
  assert.equal(choice.mode, undefined);
  assert.deepEqual(choice.notes, [
    `Couldn't check the picked mode "plan" (modes offline); skipped it.`,
    `Couldn't check the default mode "auto" (modes offline); started in claude's own default.`,
  ]);
});

test("modes are only listed when some level sets one", async () => {
  const cat = catalog();
  await chooseAgent({ defaults: defaults() }, cat);
  assert.deepEqual(cat.modeLists, []);
});

test("a provider that can't be listed falls to the next level's provider, with a note", async () => {
  const choice = await chooseAgent({ pick: { provider: "codex" }, defaults: null }, catalog({ broken: ["codex"] }));
  assert.equal(choice.provider, "claude");
  assert.deepEqual(choice.notes, [`Couldn't list codex's models (provider offline); started on claude instead.`]);
});

test("when no provider can be listed, the start fails naming each one tried and why", async () => {
  await assert.rejects(
    chooseAgent({ defaults: null }, catalog({ broken: ["claude", "codex"] })),
    { message: "No provider could start: tried claude (provider offline), codex (provider offline)" },
  );
});

test("agentLevels orders a step agent pick, step, task-wide, own; a hook agent own then task-wide, with no step", () => {
  const s = (model: string) => ({ provider: "claude", model });
  const models = { all: s("opus"), steps: { review: s("haiku"), build: s("sonnet") } };
  const step = { id: "review", name: "Review", agentSettings: s("own") };
  assert.deepEqual(agentLevels({ pick: s("pick"), models, step }), [
    { from: "pick", settings: s("pick") },
    { from: "step", step: "Review", settings: s("haiku") },
    { from: "task", settings: s("opus") },
    { from: "own", settings: s("own") },
  ]);
  assert.deepEqual(agentLevels({ models, step, hook: { agentSettings: s("hook") } }), [
    { from: "own", settings: s("hook") },
    { from: "task", settings: s("opus") },
  ]);
});

const stepChoice = (models: { all?: AgentSettings; steps?: Record<string, AgentSettings> }, own?: AgentSettings, pick?: AgentSettings, d: SessionDefaults | null = null) =>
  choose({ stack: agentLevels({ pick, models, step: { id: "review", name: "Review", agentSettings: own } }), defaults: d }, catalog());

test("a task-wide model beats the step's own when both name the same provider", async () => {
  const choice = await stepChoice({ all: { provider: "claude", model: "opus" } }, { provider: "claude", model: "haiku" });
  assert.deepEqual([choice.provider, choice.model], ["claude", "opus"]);
});

test("a task-wide provider beats the step's provider and drops the step's model", async () => {
  const choice = await stepChoice({ all: { provider: "claude" } }, { provider: "codex", model: "gpt-5-mini" });
  assert.deepEqual([choice.provider, choice.model, choice.notes], ["claude", "sonnet", []]);
});

test("a picked mode without a provider still applies over the task-wide mode", async () => {
  const choice = await stepChoice({ all: { provider: "claude", mode: "auto" } }, undefined, { mode: "plan" });
  assert.equal(choice.mode, "plan");
});

test("a hook's own provider beats the task-wide one, and the task's model then doesn't apply", async () => {
  const stack = agentLevels({ models: { all: { provider: "claude", model: "opus" } }, step: { id: "review", name: "Review" }, hook: { agentSettings: { provider: "codex" } } });
  const choice = await choose({ stack, defaults: null }, catalog());
  assert.deepEqual([choice.provider, choice.model], ["codex", "gpt-5"]);
});

test("a hook with nothing set takes the task-wide settings", async () => {
  const stack = agentLevels({ models: { all: { provider: "claude", model: "opus", effort: "xhigh" } }, step: { id: "review", name: "Review" }, hook: {} });
  assert.deepEqual(await choose({ stack, defaults: null }, catalog()), { provider: "claude", model: "opus", effort: "xhigh", notes: [] });
});

test("a stale task-wide model is skipped with a note naming the task, and the next level applies", async () => {
  const choice = await stepChoice({ all: { provider: "claude", model: "gone" } }, { provider: "claude", model: "haiku" });
  assert.equal(choice.model, "haiku");
  assert.deepEqual(choice.notes, [`The model "gone" set for this task isn't offered by claude any more; skipped it.`]);
});

test("a step setting beats the task-wide one for its step only, and a stale one names the step", async () => {
  const models = { all: { provider: "claude", model: "opus" }, steps: { review: { provider: "claude", model: "haiku" }, build: { provider: "claude", model: "sonnet" } } };
  assert.equal((await stepChoice(models)).model, "haiku");
  const other = await choose({ stack: agentLevels({ models: { all: models.all, steps: { build: models.steps.build } }, step: { id: "review", name: "Review" } }), defaults: null }, catalog());
  assert.equal(other.model, "opus", "a step entry for another step doesn't count");
  const stale = await stepChoice({ ...models, steps: { review: { provider: "claude", model: "gone" } } });
  assert.deepEqual([stale.model, stale.notes], ["opus", [`The model "gone" set for this task's Review isn't offered by claude any more; skipped it.`]]);
});
