import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSuggestion, readSuggestions } from "../shared/suggestions.ts";

const isTrack = [{ id: "quick", name: "Quick fix" }, { id: "feature", name: "Feature" }];
const s = (title: string, description = "Why it matters.") => ({ title, description });

test("no list, or an empty one, means no suggested follow-ups", () => {
  assert.deepEqual(readSuggestions(undefined, isTrack), { suggestions: [] });
  assert.deepEqual(readSuggestions(null, isTrack), { suggestions: [] });
  assert.deepEqual(readSuggestions([], isTrack), { suggestions: [] });
});

test("suggested follow-ups are read trimmed, with a track only when given", () => {
  assert.deepEqual(readSuggestions([{ title: "  Retry imports ", description: " Imports fail once a day. ", track: " quick " }, s("Tidy logs")], isTrack), {
    suggestions: [
      { title: "Retry imports", description: "Imports fail once a day.", trackId: "quick" },
      { title: "Tidy logs", description: "Why it matters.", trackId: null },
    ],
  });
});

test("a list the tracker can't file is refused with what to fix", () => {
  const refused = (raw: unknown, pattern: RegExp) => {
    const read = readSuggestions(raw, isTrack);
    assert.ok("error" in read, JSON.stringify(raw));
    assert.match(read.error, pattern);
  };
  refused("Retry imports", /must be a list/);
  refused([1, 2, 3, 4, 5, 6].map((n) => s(`Idea ${n}`)), /at most 5/);
  refused([s("Fine"), { description: "No title" }], /Suggestion 2 has no title/);
  refused([s("x".repeat(121))], /at most 120 characters/);
  refused([s("Retry imports", "  ")], /Suggestion 1 .*description/);
  refused([{ ...s("Retry imports"), track: "nope" }], /Unknown track "nope"\. Use one of: quick \(Quick fix\), feature \(Feature\)\./);
  assert.ok("suggestions" in readSuggestions([s("x".repeat(120))], isTrack), "120 characters is fine");
});

test("a suggestion's track can be given by its id or its name, in any case, and is stored as the id", () => {
  assert.deepEqual(readSuggestions([{ ...s("Retry"), track: "Quick fix" }, { ...s("Tidy"), track: "FEATURE" }], isTrack), {
    suggestions: [
      { title: "Retry", description: "Why it matters.", trackId: "quick" },
      { title: "Tidy", description: "Why it matters.", trackId: "feature" },
    ],
  });
});

// A task's suggested follow-ups, worded the way agents report them: #21 and #22 reword #20 and #19.
const s19 = { id: 19, title: `FEAT-203: show the full Shared Playlist card on Windows instead of "coming soon"` };
const s20 = { id: 20, title: "#103 welcome page: point the Windows installer link at example.com/download/windows" };

test("a reworded suggestion repeats the earlier one it's closest to", () => {
  assert.deepEqual(checkSuggestion("Welcome page (#103): point the Windows link at example.com/download/windows", false, [s19, s20]), { kind: "repeat", of: s20 });
  assert.deepEqual(checkSuggestion("FEAT-203: show the full Shared Playlist card on Windows instead of a 'coming soon' note", false, [s19, s20]), { kind: "repeat", of: s19 });
});

test("a suggestion that only shares some words is a possible repeat", () => {
  assert.deepEqual(checkSuggestion("Extension: full Shared Playlist card on Windows (replace 'coming soon')", false, [s19, s20]), { kind: "possible", of: s19 });
  const mac = { title: "Mac link on welcome page" };
  assert.deepEqual(checkSuggestion("Windows link on welcome page", false, [mac]), { kind: "possible", of: mac });
});

test("an unrelated suggestion is new", () => {
  assert.deepEqual(checkSuggestion("Rate-limit the import retries", false, [s19, s20]), { kind: "new" });
  assert.deepEqual(checkSuggestion("Anything", false, []), { kind: "new" });
});

test("three words in four shared is a repeat, two in five a possible repeat", () => {
  const four = { title: "alpha beta gamma delta" };
  assert.deepEqual(checkSuggestion("Alpha, beta, gamma", false, [four]), { kind: "repeat", of: four });
  const five = { title: "alpha beta gamma delta epsilon" };
  assert.deepEqual(checkSuggestion("alpha beta", false, [five]), { kind: "possible", of: five });
  assert.deepEqual(checkSuggestion("alpha", false, [five]), { kind: "new" });
});

test("on a tie, the earliest suggestion is the one repeated", () => {
  const first = { id: 1, title: "Tidy the logs" };
  const second = { id: 2, title: "tidy THE logs" };
  assert.deepEqual(checkSuggestion("Tidy the logs", false, [first, second]), { kind: "repeat", of: first });
});

test("distinct is read only when it's true", () => {
  assert.deepEqual(readSuggestions([{ ...s("Retry imports"), distinct: true }, { ...s("Tidy logs"), distinct: false }, { ...s("Rename"), distinct: "yes" }], isTrack), {
    suggestions: [
      { title: "Retry imports", description: "Why it matters.", trackId: null, distinct: true },
      { title: "Tidy logs", description: "Why it matters.", trackId: null },
      { title: "Rename", description: "Why it matters.", trackId: null },
    ],
  });
});

test("distinct lets a possible repeat through, never a repeat", () => {
  const mac = { title: "Mac link on welcome page" };
  assert.deepEqual(checkSuggestion("Windows link on welcome page", true, [mac]), { kind: "new" });
  assert.deepEqual(checkSuggestion("Welcome page (#103): point the Windows link at example.com/download/windows", true, [s19, s20]), { kind: "repeat", of: s20 });
});

test("a suggestion naming a track that merges PRs on its own is refused: its tasks come only from PRs", () => {
  const read = readSuggestions([{ ...s("Bump zod"), track: "deps" }], [...isTrack, { id: "deps", name: "Deps", merges: true }]);
  assert.deepEqual(read, { error: "Suggestion 1: Deps merges PRs on its own, so its tasks come only from PRs it adopts. Use one of: quick (Quick fix), feature (Feature)." });
});
