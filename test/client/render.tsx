// The only module client tests need: render a component or hook against faked RPCs (decision 30).
import "./dom.ts";
import assert from "node:assert/strict";
import { afterEach } from "node:test";
import type { PluginRpcContract, RpcInput, RpcOutput } from "@getpaseo/plugin";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, renderHook, screen, type RenderHookResult, type RenderResult } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { boardGetRpc, boardSettledRpc, sessionProvidersRpc, tracksListRpc, type CardView } from "../../shared/rpc.ts";
import { CLAUDE_AND_CODEX, polled, settledFor } from "./fixtures.ts";
import { FakeRpcProvider } from "./fake-plugin/client.tsx";
import { forgetRemembered } from "../../client/remembered.ts";
import { queryKeys } from "../../client/hooks.ts";
import { BUILTIN_TRACKS } from "../fixtures/templates.ts";

// Tests import Testing Library from here: `screen` needs the DOM as soon as it's evaluated.
export { act, fireEvent, screen, waitFor, within } from "@testing-library/react";

export interface RpcFake {
  method: string;
  handler: (input: unknown) => unknown;
}

/** Answers `contract`'s calls with `handler`; what it returns is still checked against the output schema. */
export function on<C extends PluginRpcContract>(contract: C, handler: (input: RpcInput<C>) => RpcOutput<C> | Promise<RpcOutput<C>>): RpcFake {
  return { method: contract.name, handler: handler as (input: unknown) => unknown };
}

/**
 * `board.get` and `board.settled` as the daemon answers them over every task `tasks` gives: the poll carries the
 * live ones and counts the settled ones, and the settled fetches send their cards.
 */
export function daemonBoard(tasks: CardView[] | (() => CardView[] | Promise<CardView[]>)): RpcFake[] {
  const all = async () => (typeof tasks === "function" ? await tasks() : tasks);
  return [on(boardGetRpc, async () => polled(await all())), on(boardSettledRpc, async (query) => settledFor(await all(), query))];
}

export interface RpcCall {
  method: string;
  input: unknown;
}

interface Harness {
  client: QueryClient;
  calls: RpcCall[];
}

// Every card asks for the tracks; the built-ins are what the server returns without YAML files.
export const TEMPLATES = BUILTIN_TRACKS;
const DEFAULT_TRACKS = () => ({ tracks: BUILTIN_TRACKS.map((t) => ({ ...t, template: t.id })), errors: [], templates: TEMPLATES });
const DEFAULT_RPC = [
  on(tracksListRpc, DEFAULT_TRACKS),
  on(sessionProvidersRpc, () => ({ providers: CLAUDE_AND_CODEX, error: null })),
];

const clients = new Set<QueryClient>();

// node:test has no global afterEach, so Testing Library can't clean up by itself.
afterEach(() => {
  cleanup();
  forgetRemembered();
  for (const client of clients) client.clear();
  clients.clear();
  // focusManager is process-wide; hand focus detection back to TanStack once nothing is mounted.
  focusManager.setFocused(undefined);
});

function harness(rpc: RpcFake[]): Harness & { wrapper: (props: { children: ReactNode }) => ReactElement } {
  // Queries set their own refetchInterval, which a default can't override. Interval refetches only
  // run while focused, so this turns polling off.
  focusManager.setFocused(false);
  // gcTime Infinity schedules no garbage-collection timer that could hold the process open.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } } });
  clients.add(client);
  // A test that doesn't fake tracks.list gets its reply already in the cache, as a board open for a while has
  // it; one that does sees the real first load.
  if (!rpc.some((fake) => fake.method === tracksListRpc.name)) client.setQueryData(queryKeys.tracks(), DEFAULT_TRACKS());
  const handlers = new Map([...DEFAULT_RPC, ...rpc].map((fake) => [fake.method, fake.handler]));
  const calls: RpcCall[] = [];
  const invoke = async (method: string, input: unknown) => {
    calls.push({ method, input });
    const handler = handlers.get(method);
    if (!handler) throw new Error(`no fake RPC for ${method}`);
    return handler(input);
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <FakeRpcProvider invoke={invoke}>{children}</FakeRpcProvider>
    </QueryClientProvider>
  );
  return { client, calls, wrapper };
}

export function renderWithClient(ui: ReactElement, { rpc = [] }: { rpc?: RpcFake[] } = {}): RenderResult & Harness {
  const { wrapper, ...rest } = harness(rpc);
  const result: RenderResult = render(ui, { wrapper });
  return { ...result, ...rest };
}

export function renderHookWithClient<R>(hook: () => R, { rpc = [] }: { rpc?: RpcFake[] } = {}): RenderHookResult<R, unknown> & Harness {
  const { wrapper, ...rest } = harness(rpc);
  return { ...renderHook(hook, { wrapper }), ...rest };
}

/** The task page's top row and its open menu sit outside the page's scroll, which moves and clips what's inside it. */
export function assertPinnedTopRow(more: HTMLElement, pageText: string) {
  const scroll = screen.getByTestId("task-page-scroll") as unknown as { contains(node: unknown): boolean };
  assert.ok(scroll.contains(screen.getByText(pageText)), "the page scrolls");
  assert.ok(!scroll.contains(more), "the top row doesn't");
  fireEvent.click(more);
  assert.ok(!scroll.contains(screen.getByRole("menu")), "nor does its menu");
}
