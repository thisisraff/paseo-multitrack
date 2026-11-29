// Loaded by `npm test` with `--import`, so client components can run under node:test (decision 30).
// Node strips types but can't load `.tsx`, and every client component has JSX, so `.tsx` files are
// compiled with esbuild here. `react-native` and the plugin's client SDK are swapped for test
// stand-ins: the real SDK's runtime lacks the exports the Paseo host supplies (`useSettings`, …).
// Server tests never import these, so the hooks are inert for them.
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const ALIASES: Record<string, string> = {
  "react-native": new URL("./react-native.ts", import.meta.url).href,
  "@getpaseo/plugin/client": new URL("./fake-plugin/client.tsx", import.meta.url).href,
  "@getpaseo/plugin/client/react-native": new URL("./fake-plugin/react-native.tsx", import.meta.url).href,
  "@getpaseo/plugin/client/ui": new URL("./fake-plugin/ui.tsx", import.meta.url).href,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const alias = ALIASES[specifier];
    if (alias) return { url: alias, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !url.endsWith(".tsx") || url.includes("/node_modules/")) return nextLoad(url, context);
    const path = fileURLToPath(url);
    const { code } = transformSync(readFileSync(path, "utf8"), {
      loader: "tsx",
      jsx: "automatic",
      format: "esm",
      sourcemap: "inline",
      sourcefile: path,
    });
    return { format: "module", source: code, shortCircuit: true };
  },
});
