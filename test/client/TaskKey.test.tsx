import { test } from "node:test";
import assert from "node:assert/strict";
import { KeyChip } from "../../client/task-sections.tsx";
import { copied, resetClipboard } from "./fake-plugin/react-native.tsx";
import { THEME } from "./fixtures.ts";
import { act, fireEvent, renderWithClient, screen } from "./render.tsx";

test("pressing the key copies it, and the key reads Copied for two seconds", async (t) => {
  resetClipboard();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  renderWithClient(<KeyChip taskKey="FEAT-1" theme={THEME} />);
  fireEvent.click(screen.getByRole("button", { name: "Copy FEAT-1" }));
  await act(async () => {});
  assert.ok(screen.queryByText("Copied"));
  assert.deepEqual(copied, ["FEAT-1"]);
  assert.ok(!screen.queryByText("FEAT-1"), "Copied takes the key's place");
  act(() => t.mock.timers.tick(1900));
  assert.ok(screen.queryByText("Copied"), "still there before 2 s");
  act(() => t.mock.timers.tick(200));
  assert.ok(screen.queryByText("FEAT-1"));
});

test("a copy that fails says it couldn't copy", async () => {
  resetClipboard({ fails: true });
  renderWithClient(<KeyChip taskKey="FEAT-1" theme={THEME} />);
  fireEvent.click(screen.getByRole("button", { name: "Copy FEAT-1" }));
  await screen.findByText("Couldn't copy");
  resetClipboard();
});
