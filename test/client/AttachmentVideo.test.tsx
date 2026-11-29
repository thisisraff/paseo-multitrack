import { test } from "node:test";
import assert from "node:assert/strict";
import { READ_CHUNK_BYTES } from "../../shared/attachment-refs.ts";
import { attachmentReadRpc, type AttachmentView } from "../../shared/rpc.ts";
import { Markdown, type DocFiles } from "../../client/markdown/Markdown.tsx";
import { THEME } from "./fixtures.ts";
import { fireEvent, on, renderWithClient, screen, waitFor } from "./render.tsx";

const owner = { kind: "task" as const, id: "tsk_1" };
const video: AttachmentView = { name: "QA video, round 1.webm", size: READ_CHUNK_BYTES * 2 + 10, mime: "video/webm", createdAt: "2026-10-08T00:00:00Z" };
const files = (playVideo: boolean, list: AttachmentView[] = [video]): DocFiles => ({ owner, list, playVideo });
const REPORT = "Recorded it: [QA video, round 1.webm](attachment:QA%20video%2C%20round%201.webm)\n\n1. Open the board";

type Element = { tagName: string; getAttribute(name: string): string | null; hasAttribute(name: string): boolean };
/** The `<video>` element, found by its label (the file name). */
const videoIn = () => screen.queryByLabelText("QA video, round 1.webm", { selector: "video" }) as unknown as Element | null;

/** Answers each read with `length` bytes of zeros, as base64. */
const reads = () => on(attachmentReadRpc, ({ length }) => ({ data: Buffer.alloc(length).toString("base64"), size: video.size }));

test("a video reference shows a card with its name, size and Play, and reads nothing until Play", async () => {
  const { calls } = renderWithClient(<Markdown source={REPORT} theme={THEME} files={files(true)} />, { rpc: [reads()] });
  assert.ok(screen.getByText("QA video, round 1.webm"));
  assert.ok(screen.getByText("1.5 MB"));
  assert.ok(screen.getByRole("button", { name: "Play QA video, round 1.webm" }));
  assert.ok(screen.getByText("Open the board"), "the rest of the report still renders");
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(calls.filter((c) => c.method === "attachment.read").length, 0);
});

test("image syntax for a video shows the card too", () => {
  renderWithClient(<Markdown source="![clip](attachment:QA%20video%2C%20round%201.webm)" theme={THEME} files={files(true)} />);
  assert.ok(screen.getByRole("button", { name: "Play QA video, round 1.webm" }));
});

test("Play reads every chunk in order, then plays the video from a blob: URL that's revoked when the card goes", async () => {
  const revoked: string[] = [];
  const revoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => void revoked.push(url);
  try {
    const { calls, unmount } = renderWithClient(<Markdown source={REPORT} theme={THEME} files={files(true)} />, { rpc: [reads()] });
    fireEvent.click(screen.getByRole("button", { name: "Play QA video, round 1.webm" }));
    assert.ok(screen.getByText(/Loading [0-3]\/3…/));
    await waitFor(() => assert.ok(videoIn()));
    const offsets = calls.filter((c) => c.method === "attachment.read").map((c) => (c.input as { offset: number }).offset);
    assert.deepEqual(offsets, [0, READ_CHUNK_BYTES, READ_CHUNK_BYTES * 2]);
    const element = videoIn()!;
    const src = element.getAttribute("src") ?? "";
    assert.ok(src.startsWith("blob:"), src);
    assert.ok(element.hasAttribute("controls"));
    unmount();
    assert.ok(revoked.length === 1 && revoked[0] === src, revoked.join(", "));
  } finally {
    URL.revokeObjectURL = revoke;
  }
});

test("without video playback (the phone) it's a chip, and a video that's gone is missing", () => {
  renderWithClient(<Markdown source={REPORT} theme={THEME} files={files(false)} />);
  assert.ok(!screen.queryByRole("button", { name: "Play QA video, round 1.webm" }));
  assert.ok(screen.getByText(/QA video, round 1\.webm/) && screen.getByTestId("icon-FileVideoCamera"));
  renderWithClient(<Markdown source="[gone](attachment:old.webm)" theme={THEME} files={files(true)} />);
  assert.ok(screen.getByText(/missing: old\.webm/));
});

test("a card mounted again plays the bytes already read, without reading them again", async () => {
  const { calls, rerender } = renderWithClient(<Markdown source={REPORT} theme={THEME} files={files(true)} />, { rpc: [reads()] });
  fireEvent.click(screen.getByRole("button", { name: "Play QA video, round 1.webm" }));
  await waitFor(() => assert.ok(videoIn()));
  rerender(<Markdown source="Nothing here" theme={THEME} files={files(true)} />);
  assert.ok(!videoIn());
  rerender(<Markdown source={REPORT} theme={THEME} files={files(true)} />);
  await waitFor(() => assert.ok(videoIn()));
  assert.ok(!screen.queryByRole("button", { name: "Play QA video, round 1.webm" }));
  assert.equal(calls.filter((c) => c.method === "attachment.read").length, 3);
});

test("bytes that can't be made into an object URL show an error, not Loading forever", async () => {
  const create = URL.createObjectURL;
  (URL as { createObjectURL?: unknown }).createObjectURL = undefined;
  try {
    renderWithClient(<Markdown source={REPORT} theme={THEME} files={files(true)} />, { rpc: [reads()] });
    fireEvent.click(screen.getByRole("button", { name: "Play QA video, round 1.webm" }));
    await waitFor(() => assert.ok(screen.getByText("Couldn't load QA video, round 1.webm")));
    assert.ok(!videoIn());
  } finally {
    URL.createObjectURL = create;
  }
});

const REF = "attachment:QA%20video%2C%20round%201.webm";
const second: AttachmentView = { ...video, name: "round 2.webm" };
/** The DOM this file reads: the project's TypeScript has no DOM lib. */
type Dom = { parentElement: Dom | null; children: { length: number }; textContent: string; getAttribute(name: string): string | null; compareDocumentPosition(other: Dom): number };
const dom = (node: unknown) => node as Dom;
const { getComputedStyle } = globalThis as unknown as { getComputedStyle(node: Dom): { maxHeight: string } };
const FOLLOWS = 4;
const playButton = () => dom(screen.getByRole("button", { name: "Play QA video, round 1.webm" }));
/** A paragraph's own block: `getByText` finds the inline span nested in it. */
const textBlock = (text: string) => dom(screen.getByText(text)).parentElement!;
/** Whether the node sits inside `Collapsed`'s clip, whose style is the only one here with a max height. */
const clipped = (node: Dom) => {
  for (let at: Dom | null = node; at; at = at.parentElement) if (getComputedStyle(at).maxHeight.endsWith("px")) return true;
  return false;
};

test("a folded report's video card and player sit outside the clip, its text inside", async () => {
  renderWithClient(<Markdown source={REPORT} theme={THEME} files={files(true)} collapsedLines={6} />, { rpc: [reads()] });
  assert.ok(clipped(dom(screen.getByText("Open the board"))), "the text is still clipped");
  assert.ok(!clipped(playButton()));
  fireEvent.click(playButton());
  await waitFor(() => assert.ok(videoIn()));
  assert.ok(!clipped(dom(videoIn()).parentElement!), "the video has a max height of its own");
});

test("unfolded markdown keeps the video where it is in the text", () => {
  renderWithClient(<Markdown source={`Before\n\n[v](${REF})\n\nAfter`} theme={THEME} files={files(true)} />);
  const card = dom(screen.getByText("QA video, round 1.webm"));
  assert.ok(dom(screen.getByText("Before")).compareDocumentPosition(card) & FOLLOWS);
  assert.ok(card.compareDocumentPosition(dom(screen.getByText("After"))) & FOLLOWS);
});

test("a folded report with several videos shows them all above the text, a repeated reference once", () => {
  const source = `Intro\n\n[a](${REF})\n\nMiddle\n\n[b](attachment:round%202.webm)\n\n[again](${REF})`;
  renderWithClient(<Markdown source={source} theme={THEME} files={files(true, [video, second])} collapsedLines={6} />);
  const buttons = screen.getAllByRole("button", { name: /^Play / }).map(dom);
  assert.deepEqual(buttons.map((b) => b.getAttribute("aria-label")), ["Play QA video, round 1.webm", "Play round 2.webm"]);
  assert.ok(buttons.every((b) => !clipped(b)));
  assert.ok(buttons[1]!.compareDocumentPosition(dom(screen.getByText("Intro"))) & FOLLOWS);
});

test("a video in the middle of a paragraph leaves its text in one block, with no gap", () => {
  renderWithClient(<Markdown source={`Watch\n[v](${REF})\nthis one [v](${REF}) closely`} theme={THEME} files={files(true)} collapsedLines={6} />);
  assert.equal(textBlock("closely").textContent, "Watch\nthis one closely");
});

test("a paragraph of nothing but videos leaves no empty block", () => {
  renderWithClient(<Markdown source={`[a](${REF}) [b](attachment:round%202.webm)\n\nText`} theme={THEME} files={files(true, [video, second])} collapsedLines={6} />);
  assert.ok(textBlock("Text").parentElement!.children.length === 1, "only the text is left in the fold's body");
});

test("a video-only report has no clip at all", () => {
  renderWithClient(<Markdown source={`[v](${REF})`} theme={THEME} files={files(true)} collapsedLines={6} />);
  assert.ok(!clipped(playButton()));
  const card = playButton().parentElement!.parentElement!;
  assert.ok(card.parentElement!.children.length === 1, "the card is alone in the folded view");
});

test("a video inside a list item comes out, and a bullet left empty goes while numbers stay", () => {
  const source = `1. First\n2. [v](${REF})\n3. Third with [v](${REF}) inside`;
  renderWithClient(<Markdown source={source} theme={THEME} files={files(true)} collapsedLines={6} />);
  assert.ok(!clipped(playButton()));
  assert.ok(screen.getByText("1.") && screen.getByText("3."));
  assert.equal(textBlock("inside").textContent, "Third with inside");
  assert.ok(!screen.queryByText("2."));
});

test("a list or quote of nothing but a video leaves nothing behind", () => {
  renderWithClient(<Markdown source={`- [v](${REF})\n\n> [v](${REF})\n\nText`} theme={THEME} files={files(true)} collapsedLines={6} />);
  assert.ok(!screen.queryByText("•"));
  assert.ok(textBlock("Text").parentElement!.children.length === 1);
});

test("checkbox numbers still match toggleTask when a video comes out of a task", () => {
  const toggled: number[] = [];
  const source = `- [ ] One\n- [ ] [v](${REF})\n- [ ] Three`;
  renderWithClient(<Markdown source={source} theme={THEME} files={files(true)} collapsedLines={10} onToggleTask={(i) => toggled.push(i)} />);
  const boxes = screen.getAllByRole("checkbox");
  assert.equal(boxes.length, 3, "a task holding only a video keeps its checkbox");
  for (const box of boxes) fireEvent.click(box);
  assert.deepEqual(toggled, [0, 1, 2]);
});

test("in folded markdown a gone video still reads missing, and without playback it stays a chip in the text", () => {
  renderWithClient(<Markdown source="[gone](attachment:old.webm)" theme={THEME} files={files(true)} collapsedLines={6} />);
  assert.ok(clipped(dom(screen.getByText(/missing: old\.webm/))));
  renderWithClient(<Markdown source={REPORT} theme={THEME} files={files(false)} collapsedLines={6} />);
  assert.ok(clipped(dom(screen.getByText(/QA video, round 1\.webm/))));
  assert.ok(!screen.queryByRole("button", { name: "Play QA video, round 1.webm" }));
});

test("the player survives a re-render of the folded report: same element, so the position isn't lost", async () => {
  const { rerender } = renderWithClient(<Markdown source={REPORT} theme={THEME} files={files(true)} collapsedLines={6} />, { rpc: [reads()] });
  fireEvent.click(playButton());
  await waitFor(() => assert.ok(videoIn()));
  const player = videoIn();
  rerender(<Markdown source={`${REPORT}\n\nMore text`} theme={THEME} files={files(true, [second, video])} collapsedLines={6} />);
  assert.ok(screen.getByText("More text"));
  assert.ok(videoIn() === player);
});
