// What `@getpaseo/plugin/client` resolves to in client tests: a fake RPC gateway, the client-side
// counterpart of the server tests' fake gateways. Each export is typed as the real one, so the
// typecheck fails if the SDK's signatures change.
import type * as Sdk from "@getpaseo/plugin/client";
import { createContext, useCallback, useContext, type ReactNode } from "react";

export type Invoke = (method: string, input: unknown) => Promise<unknown>;

const RpcContext = createContext<Invoke | null>(null);

export function FakeRpcProvider({ invoke, children }: { invoke: Invoke; children: ReactNode }) {
  return <RpcContext.Provider value={invoke}>{children}</RpcContext.Provider>;
}

// Parses the input, calls the handler and parses the result, like the host's `callPluginRpc`, so
// fixtures that don't match the RPC schemas fail the way they would in Paseo.
export const useRpc: typeof Sdk.useRpc = (contract) => {
  const invoke = useContext(RpcContext);
  if (!invoke) throw new Error("useRpc must run inside renderWithClient");
  return useCallback(
    async (input) => contract.output.parseAsync(await invoke(contract.name, await contract.input.parseAsync(input))),
    [invoke, contract],
  );
};

// Links (PR chip, markdown) open through the host; tests have no browser to hand them to, so they read what was opened.
export const openedUrls: string[] = [];
export const openExternalUrl: typeof Sdk.openExternalUrl = async (url) => void openedUrls.push(url);
