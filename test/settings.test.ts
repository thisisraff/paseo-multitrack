import { test } from "node:test";
import assert from "node:assert/strict";
import { clearSessionDefault, setSessionDefault } from "../shared/settings.ts";

const saved = { defaultProvider: "codex", defaultModels: { claude: "opus" }, defaultModes: { claude: "auto", codex: "auto-review" }, defaultEfforts: { claude: "high", codex: "low" } };

test("a provider's default model, mode or effort is set by id, and Provider default removes it", () => {
  assert.deepEqual(setSessionDefault(saved, "codex", "mode", "full").defaultModes, { claude: "auto", codex: "full" });
  assert.deepEqual(setSessionDefault(saved, "claude", "mode", "").defaultModes, { codex: "auto-review" });
  assert.deepEqual(setSessionDefault(saved, "claude", "effort", "low").defaultEfforts, { claude: "low", codex: "low" });
});

test("changing a provider's default model resets its default effort, and only that provider's", () => {
  const next = setSessionDefault(saved, "claude", "model", "haiku");
  assert.deepEqual(next.defaultModels, { claude: "haiku" });
  assert.deepEqual(next.defaultEfforts, { codex: "low" });
  assert.equal(next.defaultProvider, "codex");
});

test("clearSessionDefault with a field removes only that provider's saved value: clearing a model keeps its effort", () => {
  const next = clearSessionDefault(saved, "claude", "model");
  assert.deepEqual(next.defaultModels, {});
  assert.deepEqual(next.defaultEfforts, { claude: "high", codex: "low" });
  assert.deepEqual(next.defaultModes, saved.defaultModes);
});

test("clearSessionDefault without a field removes all three of the provider's values and keeps the default provider and other providers", () => {
  const next = clearSessionDefault(saved, "codex");
  assert.deepEqual(next, { defaultProvider: "codex", defaultModels: { claude: "opus" }, defaultModes: { claude: "auto" }, defaultEfforts: { claude: "high" } });
});
