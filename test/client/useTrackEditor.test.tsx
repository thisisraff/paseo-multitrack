import { test } from "node:test";
import assert from "node:assert/strict";
import { useTrackEditor, type Definition } from "../../client/tracks-editor/useTrackEditor.ts";
import { tracksGetRpc, tracksListRpc, tracksSaveRpc } from "../../shared/rpc.ts";
import { copyDraft, draftOf } from "../../shared/track-draft.ts";
import { act, on, renderHookWithClient, TEMPLATES, waitFor } from "./render.tsx";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";

const FEATURE = BUILTIN_TRACKS.find((t) => t.id === "feature")!;
const WITHOUT_FEATURE = BUILTIN_TRACKS.filter((t) => t.id !== "feature");

function freshDefinition(id: string, name: string, key: string): Definition {
  // The client's steps carry hooks without their prompts, which a draft doesn't need.
  const steps = FEATURE.steps.map(({ before: _b, after: _a, ...c }) => c);
  const { done: _d, ...feature } = FEATURE;
  const draft = copyDraft(draftOf({ ...feature, steps, source: "builtin", template: "feature" }), id, name, key);
  const template = { id: "feature", name: "Feature" };
  return { draft, source: "customized", file: null, token: "none", fileError: null, template, templatePrompts: {}, templateHooks: {}, taskCounts: {}, lastTaskNumber: null, runningAgents: 0 };
}

function renderFresh(definition: Definition, errors: { file: string; error: string; id?: string }[] = []) {
  const rendered = renderHookWithClient(() => useTrackEditor({ fresh: { definition, dir: "/tracks" } }), {
    rpc: [on(tracksListRpc, () => ({ tracks: WITHOUT_FEATURE, errors, templates: TEMPLATES }))],
  });
  return rendered;
}

test("renaming a copy of a Feature track never gives it the deleted Feature's id", async () => {
  const { result, calls } = renderFresh(freshDefinition("my-feature-2", "My feature 2", "MYFEATURE2"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "tracks.list")));
  await act(async () => {});
  act(() => result.current.rename("Spikes"));
  assert.equal(result.current.draft?.id, "spikes");
});

test("renaming a re-added Feature from its template keeps the template's id", async () => {
  const { result, calls } = renderFresh(freshDefinition("feature", "Feature", "FEAT"));
  await waitFor(() => assert.ok(calls.some((c) => c.method === "tracks.list")));
  await act(async () => {});
  act(() => result.current.rename("Features"));
  assert.equal(result.current.draft?.id, "feature");
});

test("renaming a new track doesn't take the id of a track file that failed to load", async () => {
  const { result, calls } = renderFresh(freshDefinition("my-feature-2", "My feature 2", "MYFEATURE2"), [{ file: "spikes.yaml", error: "broken", id: "spikes" }]);
  await waitFor(() => assert.ok(calls.some((c) => c.method === "tracks.list")));
  await act(async () => {});
  act(() => result.current.rename("Spikes"));
  assert.equal(result.current.draft?.id, "spikes-2");
});

test("an untouched track isn't dirty, though its rows carry editor ids", async () => {
  const def = { ...freshDefinition("feature", "Feature", "FEAT"), token: "abc", file: "feature.yaml" };
  const draft = { ...def.draft, done: [{ kind: "agent" as const, prompt: "Retro" }, { kind: "archive-workspace" as const }] };
  const { result } = renderHookWithClient(() => useTrackEditor({ trackId: "feature" }), {
    rpc: [on(tracksGetRpc, () => ({ definition: { ...def, draft }, dir: "/tracks" }))],
  });
  await waitFor(() => assert.ok(result.current.draft));
  assert.ok(result.current.draft!.done[0]!.rowId, "rows have ids in the editor");
  assert.equal(result.current.dirty, false);
});

test("saving reordered Done rows keeps their row ids, so the open row stays put", async () => {
  const def = { ...freshDefinition("feature", "Feature", "FEAT"), token: "abc", file: "feature.yaml" };
  const draft = { ...def.draft, done: [{ kind: "agent" as const, prompt: "Retro" }, { kind: "archive-workspace" as const }] };
  let file: Definition = { ...def, draft };
  const { result } = renderHookWithClient(() => useTrackEditor({ trackId: "feature" }), {
    rpc: [
      on(tracksGetRpc, () => ({ definition: file, dir: "/tracks" })),
      on(tracksSaveRpc, ({ draft: sent }) => ({ definition: (file = { ...def, draft: sent, token: "def" }) })),
    ],
  });
  await waitFor(() => assert.ok(result.current.draft));
  act(() => result.current.setDraft((d) => ({ ...d, done: [d.done[1]!, d.done[0]!] })));
  const retroId = result.current.draft!.done[1]!.rowId;
  act(() => result.current.save());
  await waitFor(() => assert.equal(result.current.base?.token, "def"));
  assert.equal(result.current.draft!.done[1]!.rowId, retroId);
  assert.equal(result.current.dirty, false);
});
