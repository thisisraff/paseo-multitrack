import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostSettings } from "../server/host-settings.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "host-settings-"));
  const file = join(dir, "host-settings.json");
  const logs: string[] = [];
  return { dir, file, logs, settings: new HostSettings(file, (m) => logs.push(m)) };
}

const DEFAULTS = {
  sessions: { defaultModels: {}, defaultEfforts: {}, defaultModes: {} },
  merge: { deleteBranch: true },
  leads: {},
};

test("a missing file means today's defaults, with nothing logged", () => {
  const { settings, logs } = setup();
  assert.deepEqual(settings.read(), DEFAULTS);
  assert.deepEqual(logs, []);
});

test("a file that already stores the auto modes keeps them", () => {
  const { settings, file } = setup();
  writeFileSync(file, JSON.stringify({ sessions: { defaultModes: { claude: "auto" } } }));
  assert.deepEqual(settings.read().sessions.defaultModes, { claude: "auto" });
});

test("saved values read back, also from a new instance, as after a reload", () => {
  const { settings, file } = setup();
  const sessions = { defaultProvider: "codex", defaultModels: { claude: "opus" }, defaultEfforts: {}, defaultModes: {} };
  assert.deepEqual(settings.save({ sessions }), { ...DEFAULTS, sessions });
  assert.deepEqual(new HostSettings(file, () => {}).read(), { ...DEFAULTS, sessions });
});

test("saving a section leaves the other one, and replaces the section whole", () => {
  const { settings } = setup();
  settings.save({ merge: { deleteBranch: false } });
  const sessions = { ...DEFAULTS.sessions, defaultProvider: "codex" };
  settings.save({ sessions });
  assert.deepEqual(settings.read(), { ...DEFAULTS, sessions, merge: { deleteBranch: false } });
  const { defaultProvider: _, ...rest } = sessions;
  settings.save({ sessions: rest });
  assert.equal(settings.read().sessions.defaultProvider, undefined, "picking Claude (default) removes the key");
  assert.equal(settings.read().merge.deleteBranch, false);
});

test("leads entered by hand in the file survive a settings save", () => {
  const { settings, file } = setup();
  writeFileSync(file, JSON.stringify({ leads: { "/repo": "bot-lead" } }));
  settings.save({ merge: { deleteBranch: false } });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).leads, { "/repo": "bot-lead" });
});

test("malformed leads are logged and ignored, cost no other setting, and stay in the file on a save", () => {
  for (const leads of [{ "/repo": null, "/other": "bot-lead" }, "bot-lead", null]) {
    const { settings, file, logs } = setup();
    const sessions = { ...DEFAULTS.sessions, defaultProvider: "codex" };
    writeFileSync(file, JSON.stringify({ sessions, merge: { deleteBranch: false }, leads }));
    assert.deepEqual(settings.read(), { sessions, merge: { deleteBranch: false }, leads: {} });
    assert.equal(logs.length, 1);
    assert.ok(logs[0]!.includes(file) && logs[0]!.includes("leads"));
    settings.save({ merge: { deleteBranch: true } });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { sessions, merge: { deleteBranch: true }, leads });
  }
});

test("an unreadable file means today's defaults and a log, and saving replaces it", () => {
  for (const text of ["{ not json", `{"merge":{"deleteBranch":"yes"}}`]) {
    const { settings, file, logs } = setup();
    writeFileSync(file, text);
    assert.deepEqual(settings.read(), DEFAULTS);
    assert.equal(logs.length, 1);
    assert.ok(logs[0]!.includes(file));
    settings.save({ merge: { deleteBranch: false } });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).merge.deleteBranch, false);
    assert.deepEqual({ ...settings.read(), merge: DEFAULTS.merge }, DEFAULTS);
  }
});

test("saving leaves only the settings file behind", () => {
  const { settings, dir } = setup();
  settings.save({ merge: { deleteBranch: false } });
  assert.deepEqual(readdirSync(dir), ["host-settings.json"]);
});
