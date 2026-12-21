import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startMcpServer, type McpToolHandlers } from "../server/mcp.ts";
import { Store } from "../server/store.ts";
import { builtinTracks } from "./fixtures/templates.ts";

// docs/mcp-tools.md documents every tool under a "## `name`" heading, and each input field as a list item
// starting with its backticked path and a colon (`questions[].options[].label`: …). This holds it to what tools/list exposes.

type Schema = { type?: string; properties?: Record<string, Schema>; items?: Schema };

function fieldPaths(schema: Schema, prefix = ""): string[] {
  return Object.entries(schema.properties ?? {}).flatMap(([name, field]) => {
    const path = `${prefix}${name}`;
    if (field.type === "array" && field.items) return [path, ...fieldPaths(field.items, `${path}[].`)];
    return [path, ...fieldPaths(field, `${path}.`)];
  });
}

function documented(doc: string): Map<string, string[]> {
  const tools = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of doc.split("\n")) {
    const heading = /^## `([a-z_]+)`\s*$/.exec(line);
    if (heading) tools.set(heading[1]!, (current = []));
    else if (line.startsWith("## ")) current = null;
    const field = /^- `([a-z_]+(?:\[\])?(?:\.[a-z_]+(?:\[\])?)*)`:/.exec(line);
    if (field && current) current.push(field[1]!);
  }
  return tools;
}

test("docs/mcp-tools.md documents every tool and every input field tools/list exposes, and nothing else", async (t) => {
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks);
  const unused = async () => {
    throw new Error("unused");
  };
  const handlers: McpToolHandlers = {
    reportOutcome: () => null, updateTask: unused, attachFile: unused, createTask: unused, startTask: unused, closeResearch: unused, archiveTask: unused, getTask: () => null, listTasks: unused, listNeedsYou: unused,
  };
  const mcp = await startMcpServer(store, builtinTracks, handlers, () => {});
  t.after(() => mcp.close());
  const res = await fetch(mcp.attachmentFor("task").mcpServers.multitrack!.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const tools = ((await res.json()) as { result: { tools: { name: string; inputSchema: Schema }[] } }).result.tools;
  const doc = documented(readFileSync(join(import.meta.dirname, "..", "docs", "mcp-tools.md"), "utf8"));
  assert.deepEqual([...doc.keys()].sort(), tools.map((t) => t.name).sort(), "one `## `name`` section per tool");
  for (const tool of tools) assert.deepEqual([...doc.get(tool.name)!].sort(), fieldPaths(tool.inputSchema).sort(), `${tool.name}'s fields`);
});

test("the README's documentation list links the MCP tools reference", () => {
  assert.match(readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8"), /\]\(docs\/mcp-tools\.md\)/);
});
