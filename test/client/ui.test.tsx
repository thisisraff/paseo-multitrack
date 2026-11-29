import { test } from "node:test";
import assert from "node:assert/strict";
import { Text, TextInput } from "react-native";
import { nextMenuItem } from "../../client/popover.tsx";
import { Choice } from "../../client/tracks-editor/fields.tsx";
import { Button, Checkbox, Chip, StepPicker, Compact, ConfirmStrip, DisclosureRow, Dropdown, Section, StatusMark, TaskDetailScope, Toggle } from "../../client/ui.tsx";
import { THEME } from "./fixtures.ts";
import { act, fireEvent, renderWithClient, screen, waitFor } from "./render.tsx";

type Styled = { style: { backgroundColor: string; minHeight: string; opacity: string } };
const styleOf = (label: string) => (screen.getByLabelText(label) as unknown as Styled).style;
const attr = (label: string, name: string) => (screen.getByLabelText(label) as unknown as { getAttribute(n: string): string | null }).getAttribute(name);
const hidden = (text: string) => {
  let node = screen.getByText(text) as unknown as { style: { display: string }; parentElement: unknown } | null;
  while (node) {
    if (node.style.display === "none") return true;
    node = node.parentElement as typeof node;
  }
  return false;
};

test("a disabled primary button is muted on surface2, not a faded accent", () => {
  renderWithClient(<Button theme={THEME} kind="primary" label="Send reply" disabled onPress={() => {}} />);
  const style = styleOf("Send reply");
  const enabled = renderWithClient(<Button theme={THEME} kind="primary" label="Send now" onPress={() => {}} />);
  const accent = styleOf("Send now").backgroundColor;
  enabled.unmount();
  renderWithClient(<Button theme={THEME} label="Secondary" onPress={() => {}} />);
  assert.ok(style.backgroundColor === styleOf("Secondary").backgroundColor, "the secondary fill, surface2");
  assert.ok(style.backgroundColor !== accent);
  assert.ok(style.opacity === "" || style.opacity === "1");
});

test("a disclosure row starts closed, toggles, and keeps its closed content mounted", () => {
  renderWithClient(
    <DisclosureRow theme={THEME} title="Timeline" count={6} summary="PR opened · 3m">
      <TextInput accessibilityLabel="Note" defaultValue="" />
    </DisclosureRow>,
  );
  assert.ok(screen.getByText("PR opened · 3m"));
  assert.ok(screen.getByText("6"));
  assert.ok(attr("Timeline", "aria-expanded") === "false");
  fireEvent.click(screen.getByLabelText("Timeline"));
  assert.ok(attr("Timeline", "aria-expanded") === "true");
  fireEvent.change(screen.getByLabelText("Note"), { target: { value: "half typed" } });
  fireEvent.click(screen.getByLabelText("Timeline"));
  assert.ok(screen.getByDisplayValue("half typed"), "still mounted while folded");
});

test("a disclosure row can start open, and onPress replaces the toggle", () => {
  let pressed = 0;
  renderWithClient(
    <>
      <DisclosureRow theme={THEME} title="Definition" initiallyOpen>
        <TextInput accessibilityLabel="Body" />
      </DisclosureRow>
      <DisclosureRow theme={THEME} title="Doc" onPress={() => pressed++}>
        <TextInput accessibilityLabel="Hidden" />
      </DisclosureRow>
    </>,
  );
  assert.ok(attr("Definition", "aria-expanded") === "true");
  fireEvent.click(screen.getByLabelText("Doc"));
  assert.equal(pressed, 1);
  assert.ok(attr("Doc", "aria-expanded") === "false");
});

test("on compact layouts a disclosure row is at least 44 tall", () => {
  renderWithClient(
    <Compact.Provider value={true}>
      <DisclosureRow theme={THEME} title="Column">
        {null}
      </DisclosureRow>
    </Compact.Provider>,
  );
  assert.ok(parseInt(styleOf("Column").minHeight) >= 44);
});

const TRACKS = [
  { id: "feature", name: "Feature" },
  { id: "quick", name: "Quick fix" },
];
const STEPS = [
  { id: "backlog", name: "Backlog", gate: null, current: false },
  { id: "build", name: "Build", gate: null, current: true },
  { id: "test", name: "Tests & QA", gate: "You", current: false },
];

test("the step picker marks the current step, which can't be picked, and reports a pick", () => {
  const picks: string[] = [];
  renderWithClient(<StepPicker theme={THEME} tracks={TRACKS} trackId="feature" onTrack={() => {}} steps={STEPS} picked={null} onPick={(id) => picks.push(id)} />);
  assert.ok(screen.getByText("You"), "gates on the right");
  fireEvent.click(screen.getByLabelText("Build"));
  fireEvent.click(screen.getByLabelText("Tests & QA"));
  assert.deepEqual(picks, ["test"]);
  assert.ok(attr("Build", "aria-disabled") === "true");
});

test("the step picker's track list opens inline below its button, and is hidden with one track", () => {
  const tracks: string[] = [];
  const { unmount } = renderWithClient(
    <StepPicker theme={THEME} tracks={TRACKS} trackId="feature" onTrack={(id) => tracks.push(id)} steps={STEPS} picked={null} onPick={() => {}} />,
  );
  assert.ok(!screen.queryByLabelText("Quick fix"));
  fireEvent.click(screen.getByLabelText("Track: Feature"));
  fireEvent.click(screen.getByLabelText("Quick fix"));
  assert.deepEqual(tracks, ["quick"]);
  assert.ok(!screen.queryByLabelText("Quick fix"), "closes after a pick");
  assert.ok(!hidden("Build"));
  unmount();
  renderWithClient(<StepPicker theme={THEME} tracks={TRACKS.slice(0, 1)} trackId="feature" onTrack={() => {}} steps={STEPS} picked={null} onPick={() => {}} />);
  assert.ok(!screen.queryByLabelText("Track: Feature"));
});

const dom = globalThis as unknown as { document: { activeElement: unknown; dispatchEvent(e: unknown): void }; KeyboardEvent: new (type: string, init: object) => unknown };
const focused = () => dom.document.activeElement;
const PICKS = [
  { id: "a", label: "Alpha" },
  { id: "b", label: "Bravo" },
  { id: "c", label: "Charlie" },
];

/** A dropdown opened the way a keyboard user opens it: its button focused, then pressed. */
function openDropdown(value = "a") {
  const picks: (string | undefined)[] = [];
  const result = renderWithClient(<Dropdown theme={THEME} label="Pick" options={PICKS} value={value} onChange={(id) => picks.push(id)} />);
  const button = screen.getByRole("button", { name: `Pick: ${PICKS.find((o) => o.id === value)!.label}` });
  (button as unknown as { focus(): void }).focus();
  fireEvent.click(button);
  return { ...result, picks, button };
}

test("a dropdown opens as a menu named by its label, with focus on its first item", async () => {
  openDropdown("b");
  assert.ok(screen.getByRole("menu", { name: "Pick" }));
  await waitFor(() => assert.ok(focused() === screen.getByRole("menuitemradio", { name: "Alpha" })));
});

const item = (name: string) => screen.getByRole("menuitemradio", { name });
const key = (k: string) => fireEvent.keyDown(focused() as HTMLElement, { key: k });

test("in a dropdown's menu ↓ and ↑ move between the items and wrap, and Home and End jump", async () => {
  openDropdown();
  await waitFor(() => assert.ok(focused() === item("Alpha")));
  key("ArrowDown");
  assert.ok(focused() === item("Bravo"));
  key("End");
  assert.ok(focused() === item("Charlie"));
  key("ArrowDown");
  assert.ok(focused() === item("Alpha"), "wraps from the last to the first");
  key("ArrowUp");
  assert.ok(focused() === item("Charlie"), "and back");
  key("Home");
  assert.ok(focused() === item("Alpha"));
});

test("Space and Enter pick the focused item, close the menu and give focus back to the button", async () => {
  for (const k of [" ", "Enter"]) {
    const { picks, button, unmount } = openDropdown();
    await waitFor(() => assert.ok(focused() === item("Alpha")));
    key("ArrowDown");
    key(k);
    if (k === "Enter") fireEvent.keyUp(focused() as HTMLElement, { key: k });
    await waitFor(() => assert.ok(!screen.queryByRole("menu")));
    assert.deepEqual(picks, ["b"], k);
    assert.ok(focused() === button, k);
    unmount();
  }
});

test("Escape closes a dropdown's menu, and so does Tab, each giving focus back to the button", async () => {
  for (const close of ["Escape", "Tab"]) {
    const { picks, button, unmount } = openDropdown();
    await waitFor(() => assert.ok(focused() === item("Alpha")));
    if (close === "Escape") act(() => dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    else key("Tab");
    await waitFor(() => assert.ok(!screen.queryByRole("menu"), close));
    assert.deepEqual(picks, []);
    assert.ok(focused() === button, close);
    unmount();
  }
});

test("a press outside a dropdown's menu closes it without picking, and is used up: it doesn't press what's under it", async () => {
  const picks: (string | undefined)[] = [];
  renderWithClient(
    <>
      <Dropdown theme={THEME} label="First" options={PICKS} value="a" onChange={(id) => picks.push(id)} />
      <Dropdown theme={THEME} label="Second" options={PICKS} value="a" onChange={(id) => picks.push(id)} />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "First: Alpha" }));
  assert.ok(screen.getByRole("menu", { name: "First" }));
  // The menu's backdrop covers the page, the other dropdown's button too: a press there lands on it.
  fireEvent.click(screen.getByLabelText("Close menu"));
  assert.ok(!screen.queryByRole("menu"), "both closed");
  assert.deepEqual(picks, []);
});

test("a dropdown's current choice is a checked menuitemradio, and its button says it opens a menu", () => {
  const { button } = openDropdown("b");
  assert.ok((item("Bravo") as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-checked") === "true");
  assert.ok((item("Alpha") as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-checked") === "false");
  const attrs = button as unknown as { getAttribute(n: string): string | null };
  assert.ok(attrs.getAttribute("aria-haspopup") === "menu");
  assert.ok(attrs.getAttribute("aria-expanded") === "true");
});

test("nextMenuItem: the arrows wrap, Home and End jump, and any other key moves nothing", () => {
  assert.equal(nextMenuItem(-1, 3, "ArrowDown"), 0);
  assert.equal(nextMenuItem(0, 3, "ArrowDown"), 1);
  assert.equal(nextMenuItem(2, 3, "ArrowDown"), 0);
  assert.equal(nextMenuItem(0, 3, "ArrowUp"), 2);
  assert.equal(nextMenuItem(-1, 3, "ArrowUp"), 2);
  assert.equal(nextMenuItem(1, 3, "Home"), 0);
  assert.equal(nextMenuItem(1, 3, "End"), 2);
  assert.equal(nextMenuItem(1, 3, "a"), null);
  assert.equal(nextMenuItem(-1, 0, "ArrowDown"), null);
});

test("the track editor's choices are a radio group of radios, the picked one checked", () => {
  renderWithClient(<Choice theme={THEME} options={[{ value: "a", label: "Agent" }, { value: "h", label: "Human" }]} value="h" onChange={() => {}} />);
  assert.ok(screen.getByRole("radiogroup"));
  assert.ok(attr("Human", "aria-checked") === "true");
  assert.ok(attr("Agent", "aria-checked") === "false");
  assert.ok(screen.getByRole("radio", { name: "Agent" }));
});

test("a disabled choice is really disabled: announced so, and a press doesn't change it", () => {
  const picks: string[] = [];
  renderWithClient(<Choice theme={THEME} options={[{ value: "a", label: "Agent" }, { value: "h", label: "Human" }]} value="h" disabled onChange={(v) => picks.push(v)} />);
  assert.ok(attr("Agent", "aria-disabled") === "true");
  fireEvent.click(screen.getByLabelText("Agent"));
  assert.deepEqual(picks, []);
});

test("a picked chip is calm: surface2 with an outline, not the accent fill", () => {
  renderWithClient(<Chip theme={THEME} label="Feature" selected onPress={() => {}} />);
  renderWithClient(<Button theme={THEME} label="Secondary" onPress={() => {}} />);
  renderWithClient(<Button theme={THEME} kind="primary" label="Create task" onPress={() => {}} />);
  assert.ok(attr("Feature", "aria-selected") === "true");
  assert.ok(styleOf("Feature").backgroundColor === styleOf("Secondary").backgroundColor, "the surface2 fill");
  assert.ok(styleOf("Feature").backgroundColor !== styleOf("Create task").backgroundColor);
});

test("a toggle chip is a button announced pressed, not selected", () => {
  renderWithClient(<Chip theme={THEME} toggle label="Show done" selected onPress={() => {}} />);
  assert.ok(attr("Show done", "aria-pressed") === "true");
  assert.ok(attr("Show done", "aria-selected") === null);
  assert.ok(screen.getByRole("button", { name: "Show done" }));
});

test("a status mark is a host icon per tone", () => {
  const icons = { needs_me: "CircleDot", working: "LoaderCircle", failed: "CircleX", done: "CircleCheck", idle: "Circle" } as const;
  for (const [tone, icon] of Object.entries(icons)) {
    const { unmount } = renderWithClient(<StatusMark theme={THEME} tone={tone as keyof typeof icons} />);
    assert.ok(screen.getByTestId(`icon-${icon}`), tone);
    unmount();
  }
});

test("only a working status mark spins", () => {
  const rotated = (icon: string) => /rotate/.test((screen.getByTestId(`icon-${icon}`) as unknown as { parentElement: { style: { transform: string } } }).parentElement.style.transform);
  const { unmount } = renderWithClient(<StatusMark theme={THEME} tone="working" />);
  assert.ok(rotated("LoaderCircle"));
  unmount();
  renderWithClient(<StatusMark theme={THEME} tone="done" />);
  assert.ok(!rotated("CircleCheck"));
});

test("a section shows its title in sentence case with a muted count", () => {
  renderWithClient(
    <Section theme={THEME} title="Sessions" count={3}>
      <></>
    </Section>,
  );
  const title = screen.getByText("Sessions") as unknown as { style: { textTransform: string } };
  assert.ok(title.style.textTransform !== "uppercase");
  assert.ok(screen.getByText("3"));
});

test("a checkbox is named by its label alone, shows a square icon and announces its checked state", () => {
  const { unmount } = renderWithClient(<Checkbox theme={THEME} label="Stop the agent" checked={false} onChange={() => {}} />);
  assert.ok(screen.getByRole("checkbox", { name: "Stop the agent", checked: false }));
  assert.ok(screen.getByTestId("icon-Square"));
  unmount();
  renderWithClient(<Checkbox theme={THEME} label="Stop the agent" checked onChange={() => {}} />);
  assert.ok(screen.getByRole("checkbox", { name: "Stop the agent", checked: true }));
  assert.ok(screen.getByTestId("icon-SquareCheck"));
});

type Painted = { style: { backgroundColor: string; color: string; borderWidth: string; borderStyle: string; minHeight: string } };
const paint = (node: unknown) => (node as Painted).style;
/** How react-native-web writes a theme colour, read off a probe so the test doesn't hard-code its format. */
function cssColor(hex: string): string {
  const probe = renderWithClient(<Text accessibilityLabel="probe" style={{ color: hex }}>probe</Text>);
  const color = paint(screen.getByLabelText("probe")).color;
  probe.unmount();
  return color;
}
const textColor = (button: string) => paint(screen.getByText(button)).color;

test("the four button roles: primary accent with accentForeground, secondary surface2 without a border, quiet muted, destructive danger", () => {
  const [accent, accentFg, surface2, muted, danger] = [THEME.colors.accent, THEME.colors.accentForeground, THEME.colors.surface2, THEME.colors.foregroundMuted, THEME.colors.statusDanger].map(cssColor);
  renderWithClient(
    <>
      <Button theme={THEME} kind="primary" label="Merge" onPress={() => {}} />
      <Button theme={THEME} kind="secondary" label="Later" onPress={() => {}} />
      <Button theme={THEME} kind="quiet" label="Use recommended" onPress={() => {}} />
      <Button theme={THEME} kind="destructive" label="Clean up anyway…" onPress={() => {}} />
    </>,
  );
  assert.ok(styleOf("Merge").backgroundColor === accent && textColor("Merge") === accentFg);
  assert.ok(styleOf("Later").backgroundColor === surface2);
  assert.ok(!paint(screen.getByLabelText("Later")).borderWidth || paint(screen.getByLabelText("Later")).borderWidth === "0px");
  assert.ok(textColor("Use recommended") === muted);
  assert.ok(styleOf("Use recommended").backgroundColor !== surface2);
  assert.ok(textColor("Clean up anyway…") === danger);
});

const heights = () => ["Primary", "Secondary", "Quiet", "Destructive"].map((l) => styleOf(l).minHeight);
const roleButtons = (
  <>
    <Button theme={THEME} kind="primary" label="Primary" onPress={() => {}} />
    <Button theme={THEME} kind="secondary" label="Secondary" onPress={() => {}} />
    <Button theme={THEME} kind="quiet" label="Quiet" onPress={() => {}} />
    <Button theme={THEME} kind="destructive" label="Destructive" onPress={() => {}} />
  </>
);

test("inside the task detail, desktop buttons are 40, 36 and 32 tall; elsewhere they keep their size", () => {
  const scoped = renderWithClient(<TaskDetailScope.Provider value={true}>{roleButtons}</TaskDetailScope.Provider>);
  assert.deepEqual(heights(), ["40px", "36px", "32px", "32px"]);
  scoped.unmount();
  renderWithClient(roleButtons);
  assert.deepEqual(heights(), ["", "", "", ""]);
});

test("on a phone, buttons keep their touch sizes inside the task detail too", () => {
  renderWithClient(
    <Compact.Provider value={true}>
      <TaskDetailScope.Provider value={true}>
        <Button theme={THEME} kind="primary" fullWidth label="Primary" onPress={() => {}} />
        <Button theme={THEME} kind="secondary" label="Secondary" onPress={() => {}} />
      </TaskDetailScope.Provider>
    </Compact.Provider>,
  );
  assert.deepEqual([styleOf("Primary").minHeight, styleOf("Secondary").minHeight], ["48px", "44px"]);
});

test("a pending button is disabled and says what it's doing; the others stay usable", () => {
  let pressed = 0;
  renderWithClient(
    <>
      <Button theme={THEME} kind="primary" label="Deploy…" pending="Checking deploy target…" onPress={() => pressed++} />
      <Button theme={THEME} label="Done with Deploy" onPress={() => pressed++} />
    </>,
  );
  assert.ok(screen.getByText("Checking deploy target…"));
  assert.ok(attr("Deploy…", "aria-disabled") === "true");
  fireEvent.click(screen.getByLabelText("Deploy…"));
  fireEvent.click(screen.getByLabelText("Done with Deploy"));
  assert.equal(pressed, 1);
});

test("a confirm strip asks in place, focuses Cancel, and Escape cancels", async () => {
  let cancelled = 0;
  let confirmed = 0;
  renderWithClient(
    <ConfirmStrip theme={THEME} icon="Trash2" question="Delete FEAT-1?" consequence="Sessions and workspace stay in Paseo." verb="Delete task" tone="destroy" onConfirm={() => confirmed++} onCancel={() => cancelled++} />,
  );
  assert.ok(screen.getByText("Delete FEAT-1?"));
  assert.ok(screen.getByText("Sessions and workspace stay in Paseo."));
  const dom = globalThis as unknown as { document: { activeElement: unknown; dispatchEvent(e: unknown): void }; KeyboardEvent: new (type: string, init: object) => unknown };
  await waitFor(() => assert.ok(dom.document.activeElement === screen.getByLabelText("Cancel")));
  assert.ok(styleOf("Delete task").backgroundColor === cssColor(THEME.colors.statusDanger), "a destroying verb is filled danger");
  dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(cancelled, 1);
  fireEvent.click(screen.getByLabelText("Delete task"));
  assert.equal(confirmed, 1);
});

test("a forward confirm strip fills its verb with the accent", () => {
  renderWithClient(<ConfirmStrip theme={THEME} icon="GitMerge" question="Merge PR #42?" verb="Merge" tone="forward" onConfirm={() => {}} onCancel={() => {}} />);
  assert.ok(styleOf("Merge").backgroundColor === cssColor(THEME.colors.accent));
});

test("a disabled toggle announces its checked and disabled state", () => {
  renderWithClient(<Toggle theme={THEME} label="Skip Review" checked disabled onChange={() => {}} />);
  const toggle = screen.getByRole("switch", { name: "Skip Review", checked: true });
  assert.ok((toggle as unknown as { getAttribute(n: string): string | null }).getAttribute("aria-disabled") === "true");
});

test("a dropdown's menu is capped to the window, so a long list scrolls instead of running off it", async () => {
  // happy-dom's documentElement is 0 tall, which would floor the cap at one item; give react-native-web a 600px window.
  const dom = globalThis as unknown as { document: { documentElement: object }; dispatchEvent(e: unknown): void; Event: new (type: string) => unknown; getComputedStyle(e: unknown): { overflowY: string } };
  const docEl = dom.document.documentElement as { clientHeight?: number };
  Object.defineProperty(docEl, "clientHeight", { configurable: true, value: 600 });
  dom.dispatchEvent(new dom.Event("resize"));
  try {
    const options = Array.from({ length: 80 }, (_, i) => ({ id: `m${i}`, label: `Model ${i}` }));
    renderWithClient(<Dropdown theme={THEME} label="Model" options={options} value="m0" onChange={() => {}} />);
    fireEvent.click(screen.getByLabelText("Model: Model 0"));
    const menu = (await screen.findByRole("menu")) as unknown as { style: { maxHeight: string }; firstElementChild: unknown };
    // The trigger measures at y 0 here, so the room is the window below it less SPACE.sm at each end, as popover.tsx places it.
    assert.ok(menu.style.maxHeight === "584px", `capped to 584px, got ${menu.style.maxHeight}`);
    const overflowY = dom.getComputedStyle(menu.firstElementChild).overflowY;
    assert.ok(overflowY === "auto", `its items scroll, got overflowY ${overflowY}`);
  } finally {
    delete docEl.clientHeight;
    dom.dispatchEvent(new dom.Event("resize"));
  }
});
