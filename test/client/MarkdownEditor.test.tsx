import { test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { MarkdownEditor } from "../../client/doc/MarkdownEditor.tsx";
import type { Caps } from "../../client/platform.ts";
import { THEME } from "./fixtures.ts";
import { fireEvent, renderWithClient, screen } from "./render.tsx";

const CAPS: Caps = { web: true, compact: false, canPasteDrop: false, canPickFiles: false, canOpenFiles: false, canPlayVideo: false };

function Editor() {
  const [value, setValue] = useState("# Old heading");
  return <MarkdownEditor theme={THEME} caps={CAPS} value={value} onChange={setValue} owner={{ kind: "task", id: "tsk_1" }} files={[]} />;
}

test("the Preview tab shows what was just typed, without waiting for the live preview's pause", () => {
  // happy-dom lays the editor out at width 0, so it's the tabbed layout, not side by side.
  renderWithClient(<Editor />);
  fireEvent.change(screen.getByLabelText("Definition (markdown)"), { target: { value: "# New heading" } });
  fireEvent.click(screen.getByRole("tab", { name: "Preview" }));
  assert.ok(screen.getByText("New heading"));
  assert.ok(!screen.queryByText("Old heading"));
});

test("Write and Preview sit in a tab list, the shown one selected", () => {
  renderWithClient(<Editor />);
  assert.ok(screen.getByRole("tablist"));
  const selected = (name: string) => (screen.getByRole("tab", { name }) as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-selected");
  assert.ok(selected("Write") === "true");
  assert.ok(selected("Preview") === "false");
  fireEvent.click(screen.getByRole("tab", { name: "Preview" }));
  assert.ok(selected("Preview") === "true");
});

test("the toolbar is icons, each named by its hint, and pressing one still edits the text", () => {
  renderWithClient(<Editor />);
  for (const icon of ["Heading", "Bold", "Italic", "Code", "List", "ListChecks", "Link"]) assert.ok(screen.getByTestId(`icon-${icon}`), icon);
  const field = screen.getByLabelText("Definition (markdown)") as unknown as { value: string };
  fireEvent.click(screen.getByLabelText("Checklist"));
  assert.ok(field.value.includes("- [ ] "), field.value);
});

test("a rendered checklist shows square icons and announces each item's checked state", () => {
  function Checklist() {
    const [value, setValue] = useState("- [x] shipped\n- [ ] next");
    return <MarkdownEditor theme={THEME} caps={CAPS} value={value} onChange={setValue} owner={{ kind: "task", id: "tsk_1" }} files={[]} />;
  }
  renderWithClient(<Checklist />);
  fireEvent.click(screen.getByRole("tab", { name: "Preview" }));
  assert.ok(screen.getByTestId("icon-SquareCheck"));
  assert.ok(screen.getByTestId("icon-Square"));
  assert.ok(screen.getByRole("checkbox", { checked: true }));
  assert.ok(screen.getByRole("checkbox", { checked: false }));
});
