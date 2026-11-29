import { test } from "node:test";
import assert from "node:assert/strict";
import { useState } from "react";
import { SessionComposer } from "../../client/StartSession.tsx";
import type { ProviderInfo, TaskView } from "../../shared/rpc.ts";
import { sessionModelsRpc, sessionModesRpc, sessionProvidersRpc, taskModelsRpc, taskStartSessionRpc } from "../../shared/rpc.ts";
import { CLAUDE_AND_CODEX, THEME, taskView } from "./fixtures.ts";
import { act, fireEvent, on, renderWithClient, screen, waitFor, within, type RpcFake } from "./render.tsx";

const MODES = [
  { id: "plan", label: "Plan Mode" },
  { id: "auto", label: "Auto mode" },
  { id: "bypass", label: "Bypass" },
];

const effort = (...ids: string[]) => ids.map((id) => ({ id, label: id[0]!.toUpperCase() + id.slice(1) }));
const MODELS: Record<string, { id: string; label: string; thinking: { id: string; label: string }[]; defaultThinkingId: string | null }[]> = {
  codex: [
    { id: "gpt-a", label: "GPT A", thinking: effort("low", "high"), defaultThinkingId: "low" },
    { id: "gpt-b", label: "GPT B", thinking: effort("low", "medium", "high"), defaultThinkingId: "medium" },
    { id: "mini", label: "Mini", thinking: [], defaultThinkingId: null },
  ],
  claude: [
    { id: "sonnet", label: "Sonnet", thinking: effort("medium", "max"), defaultThinkingId: "max" },
    { id: "opus", label: "Opus", thinking: effort("low", "high"), defaultThinkingId: "high" },
  ],
};
const DEFAULT_MODEL: Record<string, string> = { codex: "gpt-a", claude: "opus" };

type ModelsAnswer = { defaultModelId?: string | null; error?: string };

/**
 * A start without a pick uses codex (the session defaults or the step say so), in Auto mode.
 * `unpicked` replaces the models answer for that provider.
 */
/** The composer as the New session sub-view shows it: a start closes it, so the next one opens fresh. */
function Composer({ task }: { task: TaskView }) {
  const [opened, setOpened] = useState(0);
  return <SessionComposer key={opened} task={task} theme={THEME} onChanged={() => {}} onStarted={() => setOpened((n) => n + 1)} />;
}

function renderComposer({
  task = taskView(),
  unpicked,
  defaultProvider = "codex",
  providers,
  rpc = [],
}: { task?: ReturnType<typeof taskView>; unpicked?: ModelsAnswer; defaultProvider?: string; providers?: ProviderInfo[]; rpc?: RpcFake[] } = {}) {
  return renderWithClient(<Composer task={task} />, {
    rpc: [
      ...rpc,
      ...(providers ? [on(sessionProvidersRpc, () => ({ providers, error: null }))] : []),
      on(sessionModesRpc, ({ provider }) => ({ provider: provider ?? defaultProvider, modes: MODES, defaultModeId: "auto", staleDefaultModeId: null, error: null })),
      on(sessionModelsRpc, ({ provider = defaultProvider }) => {
        const answer = provider === "codex" && unpicked ? unpicked : {};
        return {
          provider,
          models: answer.error ? [] : (MODELS[provider] ?? []),
          defaultModelId: answer.defaultModelId !== undefined ? answer.defaultModelId : (DEFAULT_MODEL[provider] ?? null),
          error: answer.error ?? null,
        };
      }),
      on(taskStartSessionRpc, () => ({ task, agentId: "agt_1", workspaceId: "ws_1" })),
    ],
  });
}

const attribute = (role: string, name: string, attr: string) => (screen.getByRole(role, { name }) as unknown as { getAttribute(n: string): string | null }).getAttribute(attr);
/** Whether the open menu's item `name` is the current pick. */
const checked = (name: string) => attribute("menuitemradio", name, "aria-checked") === "true";

function startInput(calls: { method: string; input: unknown }[]) {
  return calls.find((c) => c.method === taskStartSessionRpc.name)?.input;
}

/** Open a dropdown and pick `item` from its menu. */
function choose(button: string, item: string) {
  fireEvent.click(screen.getByRole("button", { name: button }));
  fireEvent.click(screen.getByRole("menuitemradio", { name: item }));
}

test("the provider button shows the one a start without a pick would use", async () => {
  renderComposer();
  fireEvent.click(await screen.findByRole("button", { name: "Provider: Codex" }));
  assert.ok(checked("Codex"));
  assert.ok(!checked("Claude"));
  assert.ok(screen.getByText("default"));
});

test("the provider list is Paseo's available providers under its labels; a default outside them shows by its id", async () => {
  const { calls } = renderComposer({ providers: [{ id: "opencode", label: "OpenCode", status: "ready", defaultMode: null }, ...CLAUDE_AND_CODEX] });
  await screen.findByRole("button", { name: "Provider: Codex" });
  choose("Provider: Codex", "OpenCode");
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.equal((startInput(calls) as { provider?: string }).provider, "opencode");
});

test("a provider list that can't be read offers only the default, with the error", async () => {
  renderWithClient(<Composer task={taskView()} />, {
    rpc: [
      on(sessionProvidersRpc, () => ({ providers: [], error: "daemon too old" })),
      on(sessionModesRpc, ({ provider }) => ({ provider: provider ?? "codex", modes: MODES, defaultModeId: "auto", staleDefaultModeId: null, error: null })),
      on(sessionModelsRpc, ({ provider = "codex" }) => ({ provider, models: MODELS[provider] ?? [], defaultModelId: DEFAULT_MODEL[provider] ?? null, error: null })),
    ],
  });
  assert.ok(await screen.findByText("Couldn't list Paseo's providers: daemon too old"));
  fireEvent.click(await screen.findByRole("button", { name: "Provider: codex" }));
  assert.deepEqual(screen.getAllByRole("menuitemradio").map((i) => (i as unknown as { textContent: string }).textContent), ["codex"]);
});

test("a default provider outside the list shows by its id", async () => {
  renderComposer({ defaultProvider: "gemini" });
  fireEvent.click(await screen.findByRole("button", { name: "Provider: gemini" }));
  assert.deepEqual(screen.getAllByRole("menuitemradio").map((i) => (i as unknown as { textContent: string }).textContent), ["gemini", "Claude", "Codex"]);
  assert.ok(within(screen.getAllByRole("menuitemradio")[0]!).getByTestId("icon-Check"), "the pick is checked");
});

test("re-picking the default provider leaves the choice to the server", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Provider: Codex" });
  choose("Provider: Codex", "Claude");
  choose("Provider: Claude", "Codex");
  assert.ok(screen.getByRole("button", { name: "Provider: Codex" }));
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.deepEqual(startInput(calls), { id: "tsk_1", provider: undefined, mode: undefined, thinking: undefined });
});

test("text in the field adds to the step's prompt, and the field clears once the session starts", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Provider: Codex" });
  fireEvent.change(screen.getByLabelText("Prompt addition"), { target: { value: " Focus on the server " } });
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.deepEqual(startInput(calls), { id: "tsk_1", provider: undefined, append: "Focus on the server", mode: undefined, thinking: undefined });
  assert.equal((screen.getByLabelText("Prompt addition") as unknown as { value: string }).value, "");
});

test("with the replace box checked, the text replaces the step's prompt, and the box unchecks once the session starts", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Provider: Codex" });
  fireEvent.click(screen.getByRole("switch", { name: "Replace the step's prompt" }));
  fireEvent.change(screen.getByLabelText("Prompt override"), { target: { value: "Just look" } });
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.deepEqual(startInput(calls), { id: "tsk_1", provider: undefined, prompt: "Just look", mode: undefined, thinking: undefined });
  assert.ok(screen.getByRole("switch", { name: "Replace the step's prompt" }));
  assert.ok(screen.getByLabelText("Prompt addition"));
});

test("in a step with no agent step, the field is the whole prompt and there's no replace box", async () => {
  const task = taskView({ trackId: "research", stepId: "decide" });
  const { calls } = renderWithClient(<Composer task={task} />, {
    rpc: [
      on(sessionModesRpc, ({ provider }) => ({ provider: provider ?? "codex", modes: MODES, defaultModeId: "auto", staleDefaultModeId: null, error: null })),
      on(taskStartSessionRpc, () => ({ task, agentId: "agt_1", workspaceId: "ws_1" })),
    ],
  });
  await screen.findByRole("button", { name: "Provider: Codex" });
  assert.ok(!screen.queryByRole("switch"));
  fireEvent.change(screen.getByLabelText("Prompt override"), { target: { value: "Check the pager" } });
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.deepEqual(startInput(calls), { id: "tsk_1", provider: undefined, prompt: "Check the pager", mode: undefined, thinking: undefined });
});

test("in a script step, the prompt field says the step runs its command", async () => {
  renderWithClient(<Composer task={taskView({ trackId: "feature", stepId: "run-tests" })} />, {
    rpc: [on(sessionModesRpc, ({ provider }) => ({ provider: provider ?? "codex", modes: MODES, defaultModeId: "auto", staleDefaultModeId: null, error: null }))],
  });
  assert.ok(await screen.findByPlaceholderText("Prompt (this step runs its command, not an agent)"));
});

test("the mode button shows the default mode, and its menu picks another", async () => {
  const { calls } = renderComposer();
  fireEvent.click(await screen.findByRole("button", { name: "Mode: Auto" }));
  assert.ok(screen.getByText("default"));
  assert.ok(checked("Auto"));
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Plan" }));
  assert.ok(!screen.queryByRole("menuitemradio"));
  assert.ok(screen.getByRole("button", { name: "Mode: Plan" }));
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.equal((startInput(calls) as { mode?: string }).mode, "plan");
});

const dom = globalThis as unknown as { document: EventTarget & { body: EventTarget }; PointerEvent: new (type: string, init: object) => Event; KeyboardEvent: new (type: string, init: object) => Event };

test("pressing outside an open menu closes it", async () => {
  renderComposer();
  fireEvent.click(await screen.findByRole("button", { name: "Provider: Codex" }));
  assert.ok(screen.queryByRole("menuitemradio", { name: "Claude" }));
  fireEvent.click(screen.getByLabelText("Close menu"));
  assert.ok(!screen.queryByRole("menuitemradio"));
});

test("Escape closes an open menu", async () => {
  renderComposer();
  fireEvent.click(await screen.findByRole("button", { name: "Mode: Auto" }));
  assert.ok(screen.queryByRole("menuitemradio", { name: "Plan" }));
  act(() => {
    dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  assert.ok(!screen.queryByRole("menuitemradio"));
});

test("with one menu open, a press on another dropdown only closes the first, as native menus do", async () => {
  renderComposer();
  fireEvent.click(await screen.findByRole("button", { name: "Provider: Codex" }));
  // The open menu's backdrop covers the Mode button, so the press lands on the backdrop.
  fireEvent.click(screen.getByLabelText("Close menu"));
  assert.ok(!screen.queryByRole("menuitemradio"));
  fireEvent.click(screen.getByRole("button", { name: "Mode: Auto" }));
  assert.ok(screen.getByRole("menuitemradio", { name: "Plan" }));
});

test("the model button shows the model a start would use, marked as the default", async () => {
  renderComposer();
  fireEvent.click(await screen.findByRole("button", { name: "Model: GPT A" }));
  assert.ok(checked("GPT A"));
  assert.ok(!checked("GPT B"));
  assert.ok(screen.getByText("default"));
});

test("picking a model names it with the default provider", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Model: GPT A" });
  choose("Model: GPT A", "GPT B");
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.equal((startInput(calls) as { provider?: string }).provider, "codex/gpt-b");
});

test("re-picking the default model leaves the choice to the server", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Model: GPT A" });
  choose("Model: GPT A", "GPT B");
  choose("Model: GPT B", "GPT A");
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.equal((startInput(calls) as { provider?: string }).provider, undefined);
});

test("picking another provider resets the model to that provider's default", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Model: GPT A" });
  choose("Model: GPT A", "GPT B");
  choose("Provider: Codex", "Claude");
  assert.ok(await screen.findByRole("button", { name: "Model: Opus" }));
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.equal((startInput(calls) as { provider?: string }).provider, "claude");
});

test("picks are for one session: once it starts, the composer is back on the defaults", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Model: GPT A" });
  choose("Provider: Codex", "Claude");
  await screen.findByRole("button", { name: "Model: Opus" });
  choose("Model: Opus", "Sonnet");
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.ok(await screen.findByRole("button", { name: "Provider: Codex" }));
  assert.ok(await screen.findByRole("button", { name: "Model: GPT A" }));
});

test("when models can't be listed, the composer says so instead of offering a menu", async () => {
  renderComposer({ unpicked: { defaultModelId: null, error: "provider offline" } });
  assert.ok(await screen.findByText("Provider default (couldn't list models: provider offline)"));
  assert.ok(!screen.queryByRole("button", { name: /^Model:/ }));
});

test("on a step that continues another, the default model is the earlier session's", async () => {
  renderComposer({ task: taskView({ trackId: "bugfix", stepId: "fix" }) });
  assert.ok(await screen.findByRole("button", { name: "Model: Same as Diagnose" }));
  assert.ok(screen.getByRole("button", { name: "Provider: Same as Diagnose" }));
});

test("the effort button shows the default effort of the model a start would use", async () => {
  renderComposer();
  fireEvent.click(await screen.findByRole("button", { name: "Effort: Low" }));
  assert.ok(checked("Low"));
  assert.ok(!checked("High"));
  assert.ok(screen.getByText("default"));
});

test("picking an effort sends it with the start", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Effort: Low" });
  choose("Effort: Low", "High");
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  const input = startInput(calls) as { provider?: string; thinking?: string };
  assert.equal(input.thinking, "high");
  assert.equal(input.provider, undefined);
});

test("picking another model resets the effort to that model's default", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Effort: Low" });
  choose("Effort: Low", "High");
  choose("Model: GPT A", "GPT B");
  assert.ok(screen.getByRole("button", { name: "Effort: Medium" }));
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.equal((startInput(calls) as { thinking?: string }).thinking, undefined);
});

test("picking another provider resets the effort", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Effort: Low" });
  choose("Effort: Low", "High");
  choose("Provider: Codex", "Claude");
  assert.ok(await screen.findByRole("button", { name: "Effort: High" }));
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.equal((startInput(calls) as { thinking?: string }).thinking, undefined);
});

test("a model without thinking options leaves the effort to the model, and sends none", async () => {
  const { calls } = renderComposer();
  await screen.findByRole("button", { name: "Effort: Low" });
  choose("Effort: Low", "High");
  choose("Model: GPT A", "Mini");
  assert.ok(screen.getByText("Model default"));
  assert.ok(!screen.queryByRole("button", { name: /^Effort:/ }));
  fireEvent.click(screen.getByText("Start session"));
  await waitFor(() => assert.ok(startInput(calls)));
  assert.equal((startInput(calls) as { thinking?: string }).thinking, undefined);
});

test("on a continuing step, picking a model or an effort says it starts a new agent", async () => {
  for (const [button, item] of [["Model: Same as Diagnose", "GPT B"], ["Effort: Same as Diagnose", "High"]] as const) {
    const { unmount } = renderComposer({ task: taskView({ trackId: "bugfix", stepId: "fix" }) });
    await screen.findByRole("button", { name: button });
    assert.ok(!screen.queryByText(/starts a new agent/));
    choose(button, item);
    assert.ok(screen.getByText(/starts a new agent instead of continuing the Diagnose session/));
    unmount();
  }
});

test("without a default mode set, the mode button names the provider's own default mode", async () => {
  renderWithClient(<Composer task={taskView()} />, {
    rpc: [
      on(sessionProvidersRpc, () => ({ providers: [{ id: "codex", label: "Codex", status: "ready" as const, defaultMode: { id: "ask", label: "Ask" } }], error: null })),
      on(sessionModesRpc, ({ provider }) => ({ provider: provider ?? "codex", modes: MODES, defaultModeId: null, staleDefaultModeId: null, error: null })),
      on(sessionModelsRpc, ({ provider = "codex" }) => ({ provider, models: MODELS[provider] ?? [], defaultModelId: DEFAULT_MODEL[provider] ?? null, error: null })),
    ],
  });
  assert.ok(await screen.findByRole("button", { name: "Mode: Provider default (Ask)" }));
});

test("with a step setting on the continues step, the composer shows the task's settings, not Same as, and says it starts fresh", async () => {
  const models = on(taskModelsRpc, () => ({ models: { steps: { fix: { provider: "codex" } } }, uses: {} }));
  renderComposer({ task: taskView({ trackId: "bugfix", stepId: "fix" }), rpc: [models] });
  assert.ok(await screen.findByText("This task's Fix settings start a new agent instead of continuing the Diagnose session."));
  assert.ok(!screen.queryByRole("button", { name: "Model: Same as Diagnose" }));
});
