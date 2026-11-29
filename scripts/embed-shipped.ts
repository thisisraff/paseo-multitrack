// Writes server/shipped.json: the shipped library's prompts and the templates' track files, as text.
// Paseo's plugin host bundles the server and evaluates it with eval, so the plugin can't find its own
// folder at run time; JSON is the one file format both its bundler and plain Node import. The .md and
// .yaml files stay the source: run `node scripts/embed-shipped.ts` after changing one, and
// test/server-bundle.test.ts fails until you do.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SERVER = join(import.meta.dirname, "..", "server");
export const SHIPPED_JSON = join(SERVER, "shipped.json");

export function shippedJson(): string {
  const read = (dir: string, ext: string) =>
    Object.fromEntries(
      readdirSync(join(SERVER, dir))
        .filter((f) => f.endsWith(ext))
        .sort()
        .map((f) => [f.slice(0, -ext.length), readFileSync(join(SERVER, dir, f), "utf8")]),
    );
  return `${JSON.stringify({ library: read("library", ".md"), templates: read("templates", ".yaml") }, null, 2)}\n`;
}

if (process.argv[1] === import.meta.filename) writeFileSync(SHIPPED_JSON, shippedJson());
