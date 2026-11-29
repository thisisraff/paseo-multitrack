import { Document, isMap, isPair, isScalar, isSeq, parseDocument, Pair, Scalar, YAMLMap, YAMLSeq } from "yaml";
import { fileStep, fileHook, fileHooks, type TrackDraft } from "../shared/track-draft.ts";
import { AGENT_SETTING_KEYS } from "../shared/agent-settings.ts";
import { doneHook, parseDoneHooks } from "../shared/track-schema.ts";
import { doneActionsOf, type DoneAction } from "../shared/done-actions.ts";
import { DEPLOY_HOOKS, DONE, findStep, type PromptedHookSession, type PromptedTrack } from "../shared/tracks.ts";

// A track file as text (decision 14 of FEAT-45, DESIGN decision 41). A save applies the editor's
// draft to the parsed file through yaml's document model instead of regenerating it, so comments
// and layout on everything you didn't touch stay. Pure: the registry does the reading and writing.

/** The order new keys are written in; keys already in a file keep their place. */
const TRACK_KEYS = ["id", "name", "key", "description", "workspace", "merges", "template", "steps"] as const;
const STEP_KEYS = ["id", "name", "merge", "script", "minutes", "exit", "continues", "changes", "deploy", "optional", "routes", "prompt", "provider", "model", "mode", "effort"] as const;
const DONE_KEYS = ["id", "name", "before", "after"] as const;
/** A step's keys with its hooks, which the writer only touches through `syncHooks`. */
const STEP_AND_HOOK_KEYS = [...STEP_KEYS, "before", "after"] as const;
const HOOK_KEYS = ["agent", "script", "name", "prompt", ...AGENT_SETTING_KEYS, "minutes", "optional", "confirm", "in"] as const;
const DONE_HOOK_KEYS = ["agent", "script", "builtin", "name", "prompt", "provider", "model", "mode", "effort", "minutes", "optional", "confirm", "in", "local", "remote"] as const;

type TrackSetting = "name" | "key" | "description" | "workspace" | "merges";
const SETTINGS: readonly TrackSetting[] = ["name", "key", "description", "workspace", "merges"];
/** What a file that leaves a setting out gets, unless it has its template's id. */
const DEFAULTS: Record<TrackSetting, unknown> = { name: undefined, key: undefined, description: "", workspace: "worktree", merges: false };

/**
 * The file text for `draft`, starting from the file's `current` text (null: no file yet).
 * `template`: the template the track is based on, so its prompts the draft hasn't edited aren't
 * written. Only a file with the template's id (a customized track, ADR 0001) also leaves out the
 * settings and steps that equal the template's; any other file holds its whole structure.
 */
export function writeTrackFile(current: string | null, draft: TrackDraft, template?: PromptedTrack): string {
  const doc = current === null ? new Document(new YAMLMap()) : parseDocument(current);
  const root = doc.contents;
  if (!isMap(root)) throw new Error("The track file isn't a YAML map; edit it by hand.");
  const tail = current === null ? null : detachFileTail(doc, current);

  setOrdered(root, "id", draft.id, TRACK_KEYS);
  const customizes = template?.id === draft.id;
  for (const key of SETTINGS) {
    // A template without `merges` doesn't merge, so a draft's `false` over it isn't written either.
    const inherit = customizes ? (template[key] ?? DEFAULTS[key]) : DEFAULTS[key];
    const effective = root.has(key) ? root.get(key) : inherit;
    const want = (draft as Partial<Record<TrackSetting, unknown>>)[key];
    if (same(want, effective)) continue;
    if (want === undefined || same(want, inherit)) root.delete(key);
    // `merges` may be a map (its author list).
    else setOrdered(root, key, typeof want === "object" ? doc.createNode(want) : want, TRACK_KEYS);
  }

  // A file with a template's id is based on it without saying so.
  const implied = root.has("template") ? root.get("template") : customizes ? draft.id : undefined;
  if (draft.template !== implied) {
    if (draft.template === undefined || draft.template === draft.id) root.delete("template");
    else setOrdered(root, "template", draft.template, TRACK_KEYS);
  }

  const prompts = (id: string) => (template ? findStep(template, id)?.prompt : undefined);
  const steps = draft.steps.map((c) => fileStep(c, prompts(c.id)));
  const done = doneChange(root, draft, customizes ? template : undefined);
  // A customized file without steps keeps following the template's until its structure changes.
  // Done's entry sits in the steps, so listing Done's actions writes them too.
  // Hooks are structure too: a step whose hooks aren't the template's needs its `before` written.
  const templateHooks = (id: string) => (template ? findStep(template, id)?.before : undefined);
  const hooks = (id: string) => fileHooks(draft.steps.find((c) => c.id === id) ?? {}, templateHooks(id));
  const followsTemplate =
    customizes &&
    !root.has("steps") &&
    !root.has("columns") &&
    done.kind !== "set" &&
    draft.steps.every((c) => hooks(c.id) === undefined) &&
    same(steps, template.steps.filter(isWorking).map((c) => fileStep({ ...c, inherited: c.agent }, c.prompt)));
  if (!followsTemplate) syncSteps(doc, root, steps, done, (id) => ({ want: hooks(id), template: templateHooks(id) }));

  const text = doc.toString({ lineWidth: 0 });
  // yaml sets a document's closing comment off with a blank line; keep the file's own spacing.
  if (tail && !tail.spaced) {
    const printed = `\n\n${tail.text}\n`;
    if (text.endsWith(printed)) return `${text.slice(0, -printed.length)}\n${tail.text}\n`;
  }
  return text;
}

/** What a save does to the file's Done entry: leave it, write these actions, or drop them (back to what the file inherits). */
type DoneChange = { kind: "keep" } | { kind: "set"; actions: DoneAction[] } | { kind: "remove" };

/**
 * Done's actions are written only when they differ from what the file would get without them: the
 * built-in's list, else the default for the draft's workspace.
 */
function doneChange(root: YAMLMap, draft: TrackDraft, builtin: PromptedTrack | undefined): DoneChange {
  const inherit = doneActionsOf({ workspace: draft.workspace, ...(builtin?.done ? { done: builtin.done } : {}) });
  const found: unknown = root.get("steps", true) ?? root.get("columns", true);
  const last: unknown = isSeq(found) ? found.items.at(-1) : undefined;
  const hooks: unknown = isMap(last) && last.get("id") === DONE.id ? last.get("before", true) : undefined;
  const current = hooks === undefined ? null : parseDoneHooks(isSeq(hooks) ? hooks.toJSON() : hooks);
  if (current && same(current, draft.done)) return { kind: "keep" };
  if (same(draft.done, inherit)) return current ? { kind: "remove" } : { kind: "keep" };
  return { kind: "set", actions: draft.done };
}

function syncSteps(
  doc: Document,
  root: YAMLMap,
  steps: readonly Record<string, unknown>[],
  done: DoneChange,
  hooksOf: (stepId: string) => { want: Record<string, unknown>[] | undefined; template: readonly PromptedHookSession[] | undefined },
): void {
  // An older file lists its steps under `columns:`; the key is renamed in place, so its comments and place stay.
  const old = root.items.find((p) => isScalar(p.key) && p.key.value === "columns");
  if (old && !root.has("steps")) (old.key as Scalar).value = "steps";
  const found: unknown = root.get("steps", true);
  const list = isSeq(found) ? found : new YAMLSeq();
  if (list !== found) setOrdered(root, "steps", list, TRACK_KEYS);
  // yaml hangs the first item's leading comment on the sequence; give it to the item, so it moves with it.
  const first = list.items[0];
  if (list.commentBefore && first && (isMap(first) || isScalar(first))) {
    first.commentBefore = join(list.commentBefore, first.commentBefore);
    list.commentBefore = undefined;
  }
  const existing = new Map<string, YAMLMap>();
  for (const item of list.items) {
    if (isMap(item)) {
      const id = item.get("id");
      if (typeof id === "string") existing.set(id, item);
    }
  }
  const working = steps.map((step) => {
    const node = existing.get(step.id as string) ?? newStep(doc, step);
    // An older file's `deploy: true` reads as `optional` and Deploy's hooks (decision 43): it stays as
    // written while the step still reads that way, and is written out once you change either.
    const { want, template } = hooksOf(step.id as string);
    const alias = node.get("deploy") === true && readsAsAlias(node, step, want, template);
    if (node.get("deploy") === true && !alias) node.delete("deploy");
    if (!alias) syncHooks(doc, node, want);
    if (!existing.has(step.id as string)) return node;
    for (const key of STEP_KEYS) {
      if (key === "id" || (alias && (key === "deploy" || key === "optional"))) continue;
      const want = step[key];
      if (want === undefined) {
        node.delete(key);
        continue;
      }
      const has = node.get(key, true);
      const value = isMap(has) || isSeq(has) ? has.toJSON() : node.get(key);
      if (node.has(key) && same(value, want)) continue;
      if (key === "prompt") {
        // A block can't sit inside a flow map.
        node.flow = false;
        setOrdered(node, key, block(want as string), STEP_KEYS);
      } else if (key === "routes") {
        const routes = doc.createNode(want) as YAMLMap;
        routes.flow = isMap(has) ? has.flow : node.flow;
        setOrdered(node, key, routes, STEP_KEYS);
      } else {
        setOrdered(node, key, want, STEP_KEYS);
      }
    }
    return node;
  });
  const doneNode = syncDone(doc, existing.get(DONE.id), done);
  list.items = doneNode ? [...working, doneNode] : working;
}

/**
 * Writes the step's `before` list as `want` says (`fileHooks`): none, or these entries in this
 * order. An entry that was in the file already, found by its kind and name, is edited in place, so
 * its comment and layout stay and keys that didn't change aren't touched (decision 41).
 */
function syncHooks(doc: Document, node: YAMLMap, want: readonly Record<string, unknown>[] | undefined): void {
  const found: unknown = node.get("before", true);
  if (want === undefined) {
    node.delete("before");
    return;
  }
  const list = isSeq(found) ? found : new YAMLSeq();
  // As for columns: the first item's leading comment hangs on the sequence; give it to the item.
  const first = list.items[0];
  if (list.commentBefore && isMap(first)) {
    first.commentBefore = join(list.commentBefore, first.commentBefore);
    list.commentBefore = undefined;
  }
  const existing = list.items.filter(isMap);
  const used = new Set<YAMLMap>();
  list.items = want.map((entry) => {
    const map = existing.find((item) => !used.has(item) && hookKey(item.toJSON() as Record<string, unknown>) === hookKey(entry)) ?? new YAMLMap();
    used.add(map);
    for (const key of HOOK_KEYS) {
      const value = entry[key];
      if (value === undefined) map.delete(key);
      else if (!map.has(key) || !same(map.get(key), value)) {
        if (key === "prompt") map.flow = false;
        setOrdered(map, key, key === "prompt" ? block(value as string) : value, HOOK_KEYS);
      }
    }
    return map;
  });
  list.flow = want.length === 0;
  if (list !== found) {
    node.flow = false;
    setOrdered(node, "before", list, STEP_AND_HOOK_KEYS);
  }
}

/**
 * Whether a `deploy: true` step (decision 43) would still read as the draft step does: a human
 * step, optional, with the hooks the alias gives it (its own `before`, else the template's, else Deploy's).
 */
function readsAsAlias(node: YAMLMap, step: Record<string, unknown>, want: readonly Record<string, unknown>[] | undefined, template: readonly PromptedHookSession[] | undefined): boolean {
  if (step.prompt !== undefined || step.optional !== true) return false;
  const inherit = (hooks: readonly PromptedHookSession[]) => hooks.map(fileHook);
  const own: unknown = node.get("before", true);
  const reads = isSeq(own) ? (own.toJSON() as Record<string, unknown>[]) : inherit(template ?? DEPLOY_HOOKS);
  return same(canonical(want ?? inherit(template ?? [])), canonical(reads));
}

/** Entries with their keys sorted, to compare what they say whatever their key order. */
function canonical(entries: readonly Record<string, unknown>[]): unknown {
  return entries.map((e) => Object.fromEntries(Object.entries(e).sort(([a], [b]) => (a < b ? -1 : 1))));
}

/** How a hook entry is told apart from the others in its list: its kind and name. */
function hookKey(entry: Record<string, unknown>): string {
  return entry.agent !== undefined ? `agent:${String(entry.agent)}` : `script:${String(entry.name ?? entry.script)}`;
}

/** Done's entry after the save: kept as it is, its `before` rewritten, or without it (gone when that leaves only its id). */
function syncDone(doc: Document, node: YAMLMap | undefined, done: DoneChange): YAMLMap | undefined {
  if (done.kind === "keep") return node;
  if (done.kind === "remove") {
    node?.delete("before");
    return node && node.items.some((p) => keyOf(p) !== "id") ? node : undefined;
  }
  const entry = node ?? new YAMLMap();
  if (!node) entry.add(new Pair(new Scalar("id"), new Scalar(DONE.id)));
  entry.flow = false;
  const list = new YAMLSeq();
  list.flow = done.actions.length === 0;
  list.items = done.actions.map((action) => {
    const map = new YAMLMap();
    const fields = doneHook(action);
    for (const key of DONE_HOOK_KEYS) {
      const value = fields[key];
      if (value === undefined) continue;
      map.add(new Pair(new Scalar(key), key === "prompt" ? block(value as string) : doc.createNode(value)));
    }
    return map;
  });
  setOrdered(entry, "before", list, DONE_KEYS);
  return entry;
}

function newStep(doc: Document, step: Record<string, unknown>): YAMLMap {
  const node = new YAMLMap();
  for (const key of STEP_KEYS) {
    const value = step[key];
    if (value === undefined) continue;
    node.add(new Pair(new Scalar(key), key === "prompt" ? block(value as string) : doc.createNode(value)));
  }
  return node;
}

/** A prompt as a `|` block, so a diff of a prompt edit reads line by line. */
function block(text: string): Scalar {
  const scalar = new Scalar(text);
  // A bare library reference reads best on its prompt's line, as the templates write it.
  scalar.type = /^\{prompts\.[a-z][a-z0-9-]*\}$/.test(text) ? Scalar.QUOTE_DOUBLE : Scalar.BLOCK_LITERAL;
  return scalar;
}

/** Sets `key`, in place when present; a new key goes after the keys that come before it in `order`. */
function setOrdered(map: YAMLMap, key: string, value: unknown, order: readonly string[]): void {
  const at = map.items.findIndex((p) => keyOf(p) === key);
  const node = value instanceof Scalar || isMap(value) || isSeq(value) ? value : new Scalar(value);
  if (at >= 0) {
    const pair = map.items[at]!;
    // Keep an inline comment that was on the old value.
    const old = pair.value;
    if (isScalar(old) && isScalar(node) && old.comment && !node.comment) node.comment = old.comment;
    pair.value = node;
    return;
  }
  const rank = order.indexOf(key);
  const before = map.items.findIndex((p) => {
    const other = order.indexOf(keyOf(p) ?? "");
    return other > rank;
  });
  const pair = new Pair(new Scalar(key), node);
  if (before < 0) map.items.push(pair);
  else map.items.splice(before, 0, pair);
}

function keyOf(pair: unknown): string | undefined {
  if (!isPair(pair)) return undefined;
  const key = isScalar(pair.key) ? pair.key.value : pair.key;
  return typeof key === "string" ? key : undefined;
}

/**
 * yaml attaches comments at the very end of a file to the last node, which then moves (and
 * re-indents) them with it. Lines that sit at the file's end at column 0 belong to the document.
 */
function detachFileTail(doc: Document, text: string): { text: string; spaced: boolean } | null {
  const lines = text.replace(/\n+$/, "").split("\n");
  const tail: string[] = [];
  while (lines.length && /^#/.test(lines.at(-1)!)) tail.unshift(lines.pop()!);
  if (tail.length === 0) return null;
  const comment = tail.map((line) => line.slice(1)).join("\n");
  const found = { text: tail.join("\n"), spaced: lines.at(-1) === "" };
  if (doc.comment?.endsWith(comment)) return found;
  let node: unknown = doc.contents;
  while (node) {
    const holder = node as { comment?: string | null };
    if (holder.comment?.endsWith(comment)) {
      const rest = holder.comment.slice(0, -comment.length).replace(/\n$/, "");
      holder.comment = rest || undefined;
      doc.comment = join(doc.comment ?? undefined, comment) ?? null;
      return found;
    }
    if (isMap(node) || isSeq(node)) {
      const last: unknown = node.items.at(-1);
      node = isPair(last) ? (last.value ?? last.key) : last;
    } else node = undefined;
  }
  return null;
}

function join(a: string | null | undefined, b: string | null | undefined): string | undefined {
  return [a, b].filter((x) => x).join("\n") || undefined;
}

function isWorking(step: { id: string }): boolean {
  return step.id !== "backlog" && step.id !== "done";
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
