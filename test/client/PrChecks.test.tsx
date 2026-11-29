import { test } from "node:test";
import assert from "node:assert/strict";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { TaskPanel } from "../../client/TaskPanel.tsx";
import { TOUCH_TARGET } from "../../client/ui.tsx";
import type { HookRow } from "../../shared/hook-rows.ts";
import type { PrCheck } from "../../shared/pull-request.ts";
import { taskByWorkspaceRpc, taskGetRpc, type TaskView } from "../../shared/rpc.ts";
import { THEME, doneTask, taskView } from "./fixtures.ts";
import { openedUrls } from "./fake-plugin/client.tsx";
import { act, fireEvent, on, renderWithClient, screen, waitFor, within } from "./render.tsx";

const PROPS = { context: "workspace", theme: THEME, host: { id: "local", label: "Local" }, layout: { compact: false, platform: "web" }, workspaceId: "wks_1" } as PluginWorkspacePanelProps;
const PR = { number: 42, url: "https://github.com/o/r/pull/42", state: "open" as const };
const check = (name: string, state: PrCheck["state"]): PrCheck => ({ name, state, url: `https://github.com/o/r/actions/${name}` });
const CHECKS = [check("CI / Lint", "failed"), check("CI / Deploy", "pending"), check("CI / Docs", "skipped"), check("CI / Typecheck & test", "passed")];

function renderPage(task: TaskView, hooks: HookRow[] = []) {
  return renderWithClient(<TaskPanel {...PROPS} />, {
    rpc: [
      on(taskByWorkspaceRpc, () => ({ taskId: task.id })),
      on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks, suggestions: [] })),
    ],
  });
}
const LINE = "Checks: 1 failed, 1 pending, 1 skipped, 1 passed";
const building = (over: Partial<TaskView> = {}) => taskView({ title: "Playlist import", workspaceId: "wks_1", stepId: "build", pr: PR, prChecks: CHECKS, ...over });

test("an open or draft PR's checks fold to a chip of counts in the PR line, with only the failed rows under it", async () => {
  for (const state of ["open", "draft"] as const) {
    const { unmount } = renderPage(building({ pr: { ...PR, state } }));
    await screen.findByText("Playlist import");
    const chip = within(screen.getByRole("button", { name: LINE }));
    assert.ok(chip.getByTestId("icon-ChevronDown"), state);
    assert.ok(chip.getAllByText("1").length === 4, state);
    assert.ok(!chip.queryByText("1 failed"), state);
    // In the PR line, not a section of its own.
    assert.ok(!screen.queryByText("Checks"), state);
    assert.ok(screen.getByText("CI / Lint"), state);
    assert.ok(!screen.queryByText("CI / Deploy"), state);
    assert.ok(!screen.queryByText("CI / Docs"), state);
    assert.ok(!screen.queryByText("CI / Typecheck & test"), state);
    unmount();
  }
});

test("tapping the line unfolds every row below the failed ones, and tapping again folds them", async () => {
  renderPage(building());
  const line = await screen.findByRole("button", { name: LINE });
  const expanded = () => (line as unknown as { getAttribute(name: string): string | null }).getAttribute("aria-expanded");
  assert.ok(expanded() === "false");
  fireEvent.click(line);
  assert.ok(expanded() === "true");
  assert.ok(within(line).getByTestId("icon-ChevronUp"));
  for (const c of CHECKS) assert.ok(screen.getByText(c.name), c.name);
  fireEvent.click(line);
  assert.ok(!screen.queryByText("CI / Deploy"));
  assert.ok(screen.getByText("CI / Lint"));
});

test("the line counts only the states present, and only the failed count stands out", async () => {
  renderPage(building({ prChecks: [check("a", "failed"), check("b", "pending"), check("c", "pending"), check("d", "passed"), check("e", "passed"), check("f", "passed")] }));
  const line = within(await screen.findByRole("button", { name: "Checks: 1 failed, 2 pending, 3 passed" }));
  const color = (text: string) => (line.getByText(text) as unknown as { style: { color: string } }).style.color;
  assert.ok(color("2") === color("3"));
  assert.ok(color("1") !== color("2"));
  assert.ok(!line.queryByText("0"));
});

test("a lone count is a bare number too, so the chip fits the PR line", async () => {
  renderPage(building({ prChecks: [check("a", "passed"), check("b", "passed")] }));
  const chip = within(await screen.findByRole("button", { name: "Checks: 2 passed" }));
  assert.ok(chip.getByText("2"));
  assert.ok(!chip.queryByText("2 passed"));
});

test("with no failure the line stands alone, with no rows under it", async () => {
  renderPage(building({ prChecks: [check("CI / Deploy", "pending"), check("CI / Typecheck & test", "passed")] }));
  assert.ok(await screen.findByRole("button", { name: "Checks: 1 pending, 1 passed" }));
  assert.ok(!screen.queryByText("CI / Deploy"));
  assert.ok(!screen.queryByText("CI / Typecheck & test"));
});

test("when every check failed there's nothing to unfold: no chevron and no button, but the counts are still exposed", async () => {
  for (const names of [["CI / Lint"], ["CI / Lint", "CI / Test"]]) {
    const label = `Checks: ${names.length} failed`;
    const { unmount } = renderPage(building({ prChecks: names.map((name) => check(name, "failed")) }));
    const line = within(await screen.findByLabelText(label));
    assert.ok(line.getByText(String(names.length)));
    assert.ok(!screen.queryByRole("button", { name: label }));
    assert.ok(!line.queryByTestId("icon-ChevronUp"));
    assert.ok(!line.queryByTestId("icon-ChevronDown"));
    for (const name of names) assert.ok(screen.getByText(name));
    unmount();
  }
});

test("a refetch keeps the fold as it is, and a check that failed while folded appears as a row", async () => {
  let task = building();
  const { client } = renderWithClient(<TaskPanel {...PROPS} />, {
    rpc: [
      on(taskByWorkspaceRpc, () => ({ taskId: task.id })),
      on(taskGetRpc, () => ({ task, agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
    ],
  });
  const refetch = async (prChecks: PrCheck[]) => {
    task = building({ prChecks });
    await act(() => client.invalidateQueries());
  };
  await screen.findByRole("button", { name: LINE });

  await refetch([check("CI / Lint", "failed"), check("CI / Deploy", "failed"), check("CI / Docs", "skipped"), check("CI / Typecheck & test", "passed")]);
  await waitFor(() => assert.ok(screen.getByText("CI / Deploy")));
  assert.ok(!screen.queryByText("CI / Docs"), "still folded");

  fireEvent.click(screen.getByRole("button", { name: "Checks: 2 failed, 1 skipped, 1 passed" }));
  await refetch(CHECKS);
  await screen.findByRole("button", { name: LINE });
  assert.ok(screen.getByText("CI / Docs"), "still unfolded");
});

test("the line reaches the touch target on a compact layout", async () => {
  renderWithClient(<TaskPanel {...PROPS} layout={{ compact: true, platform: "web" } as PluginWorkspacePanelProps["layout"]} />, {
    rpc: [
      on(taskByWorkspaceRpc, () => ({ taskId: "t" })),
      on(taskGetRpc, () => ({ task: building(), agents: [], events: [], attachments: [], snapshot: null, hooks: [], suggestions: [] })),
    ],
  });
  const line = await screen.findByRole("button", { name: LINE });
  assert.ok((line as unknown as { style: { minHeight: string } }).style.minHeight === `${TOUCH_TARGET}px`);
});

test("PR checks are hidden once they're no longer kept fresh", async () => {
  const stale: [string, Partial<TaskView>][] = [
    ["merged", { pr: { ...PR, state: "merged" } }],
    ["closed", { pr: { ...PR, state: "closed" } }],
    ["archived", { archivedAt: "2026-10-02T10:00:00.000Z" }],
    ["worktree gone", { workspaceId: null }],
  ];
  for (const [why, over] of stale) {
    const { unmount } = renderPage(building(over));
    await screen.findByText("Playlist import");
    assert.ok(!screen.queryByText("CI / Lint"), why);
    assert.ok(!screen.queryByText("Checks"), why);
    unmount();
  }
});

test("an open PR with no checks has no Checks section, and no line saying so", async () => {
  renderPage(building({ prChecks: [] }));
  await screen.findByText("Playlist import");
  assert.ok(!screen.queryByText("Checks"));
  assert.ok(!screen.queryByText(/No checks/));
});

test("a row opens the check on GitHub", async () => {
  renderPage(building());
  fireEvent.click(await screen.findByLabelText("CI / Lint: failed, open on GitHub"));
  assert.equal(openedUrls.at(-1), "https://github.com/o/r/actions/CI / Lint");
});

test("failed rows stand out", async () => {
  renderPage(building());
  const color = (name: string) => (screen.getByText(name) as unknown as { style: { color: string } }).style.color;
  fireEvent.click(await screen.findByRole("button", { name: LINE }));
  assert.ok(color("CI / Lint") !== color("CI / Typecheck & test"));
  assert.ok(color("CI / Lint") !== color("CI / Deploy"));
});

test("Done keeps listing its wrap-up steps, not the PR's checks, under Checks", async () => {
  const hooks: HookRow[] = [{ name: "Snapshot", kind: "builtin", state: "done", detail: null, agentId: null, current: false, earlier: [] }];
  renderPage(doneTask({ state: "done" }, { title: "Playlist import", workspaceId: "wks_1", pr: PR, prChecks: CHECKS }), hooks);
  await screen.findByText("Playlist import");
  assert.ok(screen.getByText("Snapshot"));
  assert.ok(screen.getByText("Checks"));
  assert.ok(!screen.queryByText("CI / Lint"));
});

// The chip and its rows read as one tab whenever rows show: a neck under the chip and a rounded inner corner beside it.
const joined = () => !!screen.queryByTestId("pr-checks-neck") && !!screen.queryByTestId("pr-checks-corner");

test("the chip joins its rows as one tab whenever rows show: failed rows folded, unfolded, and only failed checks", async () => {
  const { unmount } = renderPage(building());
  const line = await screen.findByRole("button", { name: LINE });
  assert.ok(joined(), "failed rows while folded");
  fireEvent.click(line);
  assert.ok(joined(), "unfolded");
  unmount();
  renderPage(building({ prChecks: [check("CI / Lint", "failed")] }));
  await screen.findByLabelText("Checks: 1 failed");
  assert.ok(joined(), "only failed checks");
});

test("with every check passing and folded, the chip is plain: no tab until it unfolds", async () => {
  renderPage(building({ prChecks: [check("a", "passed"), check("b", "passed")] }));
  const line = await screen.findByRole("button", { name: "Checks: 2 passed" });
  assert.ok(!joined());
  fireEvent.click(line);
  assert.ok(joined());
});

test("the chip keeps one fill folded and unfolded: the chevron alone shows the fold", async () => {
  renderPage(building());
  const line = await screen.findByRole("button", { name: LINE });
  const fill = () => (line as unknown as { style: { backgroundColor: string } }).style.backgroundColor;
  const folded = fill();
  fireEvent.click(line);
  assert.ok(fill() === folded);
});
