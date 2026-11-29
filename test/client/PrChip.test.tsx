import { test } from "node:test";
import assert from "node:assert/strict";
import { PrChip } from "../../client/PrChip.tsx";
import { prLabel, type PullRequest } from "../../shared/pull-request.ts";
import { THEME } from "./fixtures.ts";
import { renderWithClient, screen } from "./render.tsx";

function chipColor(state: PullRequest["state"]): string {
  const pr: PullRequest = { number: 42, url: "https://github.com/o/r/pull/42", state };
  renderWithClient(<PrChip pr={pr} theme={THEME} />);
  const text = screen.getByText(prLabel(pr)) as unknown as { style: { color: string } };
  return text.style.color;
}

test("a merged PR's chip is purple, like GitHub's merged badge; an open one keeps the accent", () => {
  const merged = chipColor("merged");
  assert.ok(merged === "rgba(137, 87, 229, 1.00)", `merged chip is ${merged}`);
  const open = chipColor("open");
  assert.ok(open !== merged, `open chip is ${open}`);
});
