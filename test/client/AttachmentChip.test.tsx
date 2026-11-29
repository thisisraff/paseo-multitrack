import { test } from "node:test";
import assert from "node:assert/strict";
import { AttachmentChip } from "../../client/markdown/AttachmentChip.tsx";
import { THEME } from "./fixtures.ts";
import { renderWithClient, screen } from "./render.tsx";

test("a chip shows its file kind as a host icon, not an emoji (decision 62)", () => {
  renderWithClient(<AttachmentChip name="notes.csv" theme={THEME} />);
  assert.ok(screen.getByTestId("icon-FileSpreadsheet"));
  assert.ok(!screen.queryByText(/📊/));
});
