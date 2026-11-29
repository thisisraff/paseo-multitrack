import { test } from "node:test";
import assert from "node:assert/strict";
import { UPLOAD_CHUNK_BYTES } from "../shared/attachment-refs.ts";
import * as rpc from "../shared/rpc.ts";

test("every RPC contract has a method name Paseo accepts", () => {
  // Paseo's own rule; defineRpc also throws on load if a name breaks it.
  const names = Object.values(rpc as Record<string, unknown>)
    .filter((v): v is { name: string; input: unknown; output: unknown } => typeof v === "object" && v !== null && "input" in v && "output" in v && "name" in v)
    .map((c) => c.name);
  assert.ok(names.length >= 9);
  for (const name of names) assert.match(name, /^[a-z][a-z0-9._-]*$/);
  assert.equal(new Set(names).size, names.length, "names are unique");
});

test("an upload chunk carries at most one chunk's worth of base64", () => {
  const input = rpc.attachmentUploadChunkRpc.input;
  const full = Buffer.alloc(UPLOAD_CHUNK_BYTES).toString("base64");
  assert.ok(input.safeParse({ uploadId: "u", index: 0, data: full }).success);
  assert.ok(!input.safeParse({ uploadId: "u", index: 0, data: `${full}AAAA` }).success);
});
