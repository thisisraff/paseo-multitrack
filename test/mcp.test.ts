import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startMcpServer, MCP_SERVER_NAME, type McpToolHandlers, type NeedsYouList, type TaskList, type TaskSummary } from "../server/mcp.ts";
import { type TrackSource } from "../shared/tracks.ts";
import { TrackRegistry } from "../server/tracks-registry.ts";
import { Store, type SuggestionCheck } from "../server/store.ts";
import type { SuggestionView } from "../shared/suggestions.ts";
import { OUTCOME_INSTRUCTIONS } from "../shared/outcome.ts";
import { builtinTracks } from "./fixtures/templates.ts";

const summary = {
  key: "FEAT-12",
  title: "Retry imports",
  trackName: "Feature",
  stepName: "Review",
  ballReason: "Agent working",
  projectName: "repo",
  pr: { number: 42, url: "https://github.com/o/r/pull/42", state: "draft" as const },
  description: "Imports fail on 429s.",
  version: 3,
  latestOutcome: { stepName: "Build", kind: "done" as const, message: "Added a retry with backoff." },
  archivedAt: null as string | null,
  originKey: null as string | null,
  suggestions: [] as TaskSummary["suggestions"],
};

const row = {
  key: "FEAT-12",
  title: "Retry imports",
  trackName: "Feature",
  stepName: "Review",
  projectName: "repo",
  pr: { number: 42, url: "https://github.com/o/r/pull/42", state: "open" as const },
  archived: false,
  closed: null,
  createdAt: "2026-10-11T08:30:00.000Z",
  updatedAt: "2026-10-12T14:03:27.000Z",
};

const waiting = {
  key: "FEAT-12",
  title: "Retry imports",
  trackName: "Feature",
  stepName: "Plan",
  projectName: "repo",
  reason: "Approval",
  waited: "3h ago",
  questions: 0,
  pr: { number: 42, url: "https://github.com/o/r/pull/42", state: "draft" as const },
  parked: false,
};

async function setup(
  tracks: TrackSource = builtinTracks,
  found: TaskSummary = summary,
  listed: TaskList = { scope: { projectName: "repo", fellBack: false }, rows: [row], total: 1 },
  needsYou: NeedsYouList = { scope: { projectName: "repo", fellBack: false }, rows: [waiting] },
) {
  const store = new Store(new DatabaseSync(":memory:"), tracks);
  const calls: unknown[] = [];
  // What the tracker answers to the next reports' suggested follow-ups; none means nothing to check.
  const checks: SuggestionCheck[] = [];
  const handlers: McpToolHandlers = {
    reportOutcome: (agentId, outcome) => {
      if (agentId === "stranger") throw new Error("This session isn't linked to a tracked task.");
      calls.push(["report", agentId, outcome]);
      return checks.shift() ?? null;
    },
    updateTask: async (agentId, patch) => {
      calls.push(["update", agentId, patch]);
      return { key: "FEAT-12", title: patch.title ?? "Retry imports", version: 4 };
    },
    createTask: async (agentId, input) => {
      if (input.project === "nowhere") throw new Error("Unknown project");
      calls.push(["create", agentId, input]);
      if (agentId === "step-agent") return { suggested: { taskKey: "FEAT-1", title: input.title, check: checks.shift() ?? { skipped: [], held: [], all: [suggestion(24, input.title)] } } };
      const start = !input.start
        ? undefined
        : input.title === "Refused"
          ? { status: "refused" as const, message: "Only a session you're driving can start work, and step and hook agents run unattended" }
          : input.title === "Failed"
            ? { status: "failed" as const, stepName: "Define", message: "provider offline" }
            : { status: "started" as const, stepName: "Define" };
      return { id: "tsk_new", key: "FEAT-12", title: input.title, trackName: "Feature", projectName: "repo", ...(start ? { start } : {}) };
    },
    attachFile: async (agentId, input) => {
      if (input.path.startsWith("/etc")) throw new Error("/etc/passwd is outside the task's workspace.");
      calls.push(["attach", agentId, input]);
      return { name: input.name ?? "a.webm", ref: `attachment:${encodeURIComponent(input.name ?? "a.webm")}` };
    },
    archiveTask: async (agentId, task) => {
      calls.push(["archive", agentId, task]);
      if (task === "FEAT-3") throw new Error("FEAT-3 has a session working. Wait for it to finish, then archive it.");
      return { key: "FEAT-12", title: "Retry imports", already: task === "FEAT-9" };
    },
    startTask: async (agentId, input) => {
      calls.push(["start", agentId, input]);
      if (input.task === "FEAT-3") throw new Error("FEAT-3 is in Build, not Backlog; nothing changed.");
      return { key: "FEAT-12", title: "Retry imports", stepName: "Define", error: input.task === "FEAT-4" ? "provider offline" : null };
    },
    closeResearch: async (agentId, input) => {
      calls.push(["close", agentId, input]);
      if (input.task === "RES-3") throw new Error("RES-3 is in Research, not Decide; nothing changed.");
      return { key: "RES-12", title: "Pick a queue", suggestions: input.task === "RES-12" ? [{ id: 7, title: "Build it", state: "open", filedTaskKey: null, trackName: "Feature" }] : [] };
    },
    getTask: (ref) => (/^(feat-|#)?12$/i.test(ref) || ref === "tsk_12" ? found : /^bug-12$/i.test(ref) ? found : null),
    listTasks: async (agentId, input) => {
      if (input.step === "nope") throw new Error('Unknown step "nope". Steps: Backlog, Review, Done.');
      calls.push(["list", agentId, input]);
      return listed;
    },
    listNeedsYou: async (agentId, input) => {
      calls.push(["needs-you", agentId, input]);
      return needsYou;
    },
  };
  const logs: string[] = [];
  const mcp = await startMcpServer(store, tracks, handlers, (line) => logs.push(line));
  const server = mcp.attachmentFor("task").mcpServers.multitrack!;
  const sessionUrl = mcp.attachmentFor("session").mcpServers[MCP_SERVER_NAME]!.url;
  const rpc = async (body: unknown, agentId?: string, url = server.url) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(agentId ? { "x-agent-id": agentId } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: res.status === 200 ? await res.json() : null };
  };
  const createTask = (args: unknown, agentId?: string, url = sessionUrl) =>
    rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_task", arguments: args } }, agentId, url);
  const listTasks = async (args: unknown, agentId?: string) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tasks", arguments: args } }, agentId, sessionUrl)).json.result as { isError: boolean; content: { text: string }[] };
  const listNeedsYou = async (args: unknown, agentId?: string) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_needs_you", arguments: args } }, agentId, sessionUrl)).json.result as { isError: boolean; content: { text: string }[] };
  return { store, mcp, calls, checks, logs, rpc, server, sessionUrl, createTask, listTasks, listNeedsYou };
}

test("speaks enough MCP for a client to list and call tools", async (t) => {
  const { mcp, calls, rpc } = await setup();
  t.after(() => mcp.close());
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.json.result.protocolVersion, "2025-06-18");
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string };
  assert.equal(init.json.result.serverInfo.name, "multitrack");
  assert.equal(init.json.result.serverInfo.version, version, "bump PLUGIN_VERSION in server/mcp.ts with package.json");
  assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const tools = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(tools.json.result.tools.map((t: { name: string }) => t.name), ["create_task", "get_task", "list_tasks", "list_needs_you", "update_task", "archive_task", "start_task", "close_research", "report_outcome", "attach_file"]);

  const call = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "report_outcome", arguments: { kind: "done", message: "Plan" } } }, "agent-1");
  assert.equal(call.json.result.isError, false);
  assert.deepEqual(calls, [["report", "agent-1", { kind: "done", message: "Plan" }]]);
});

test("tool errors come back as tool results, not transport errors", async (t) => {
  const { mcp, rpc } = await setup();
  t.after(() => mcp.close());
  const call = (args: unknown, agentId?: string) =>
    rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: args } }, agentId);
  assert.equal((await call({ kind: "done", message: "x" })).json.result.isError, true, "no agent id");
  assert.equal((await call({ kind: "done", message: "x" }, "${PASEO_AGENT_ID}")).json.result.isError, true, "unexpanded header");
  assert.equal((await call({ kind: "maybe", message: "x" }, "agent-1")).json.result.isError, true, "bad kind");
  assert.match((await call({ kind: "done", message: "x" }, "stranger")).json.result.content[0].text, /isn't linked/);
});

test("every refused tool call is logged with the agent, the tool and the error, and never its arguments", async (t) => {
  const { mcp, logs, rpc, createTask } = await setup();
  t.after(() => mcp.close());
  const call = (name: string, args: unknown, agentId?: string) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, agentId);
  await createTask({ title: "x".repeat(121) + "SENTINEL", description: "Why." }, "agent-1");
  await call("nope", {}, "agent-1");
  await createTask({ title: "Retry", description: "Why.", project: "nowhere" }, "agent-1");
  await call("report_outcome", { kind: "done", message: "SENTINEL" });
  const refused = logs.filter((l) => l.includes("refused"));
  assert.deepEqual(refused, [
    "agent agent-1 create_task refused: Keep the title card-sized: at most 120 characters. Put the detail in the description.",
    "agent agent-1 nope refused: Unknown tool: nope",
    "agent agent-1 create_task refused: Unknown project",
    "agent unknown report_outcome refused: Can't tell which session is calling (no agent id). End your final message with [[outcome: <kind>]] instead.",
  ]);
  assert.ok(!logs.some((l) => l.includes("SENTINEL")));
});

test("create_task takes a track by its name and passes its id on; an unknown one names the tracks", async (t) => {
  const { mcp, calls, createTask } = await setup();
  t.after(() => mcp.close());
  assert.equal((await createTask({ title: "Retry", description: "Why.", track: "Bug fix" }, "agent-1")).json.result.isError, false);
  assert.equal((await createTask({ title: "Retry", description: "Why.", track: "bugfix" }, "agent-1")).json.result.isError, false);
  assert.deepEqual(calls.map((c) => (c as [string, string, { track?: string }])[2].track), ["bugfix", "bugfix"]);
  const unknown = (await createTask({ title: "Retry", description: "Why.", track: "nope" }, "agent-1")).json.result;
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown track "nope"\. Use one of: .*bugfix \(Bug fix\)/);
});

test("attach_file without a caller says the file can't be attached from this session, with no report remedy", async (t) => {
  const { mcp, rpc } = await setup();
  t.after(() => mcp.close());
  const text = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "attach_file", arguments: { path: "a.webm" } } })).json.result.content[0].text as string;
  assert.match(text, /the file can't be attached from this session/);
  assert.doesNotMatch(text, /\[\[outcome/);
});

test("update_task and the outcome instructions both say a description edit names the definition version", async (t) => {
  const { mcp, rpc } = await setup();
  t.after(() => mcp.close());
  const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json.result.tools as { name: string; description: string }[];
  for (const text of [tools.find((t) => t.name === "update_task")!.description, OUTCOME_INSTRUCTIONS]) assert.match(text, /description edit names the definition version/);
});

test("the marker fallback says nothing may follow the message", () => {
  assert.match(OUTCOME_INSTRUCTIONS, /`\[\[outcome: <kind>\]\]` followed by the message, with nothing after it\./);
});

test("report_outcome passes a question outcome's questions on, trimmed, with blanks as null", async (t) => {
  const { mcp, calls, rpc } = await setup();
  t.after(() => mcp.close());
  const report = (args: unknown) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: args } }, "agent-1");
  const questions = [
    { text: " Which DB? ", options: [{ label: "Postgres", description: "We run it already", recommended: true }, { label: " SQLite ", description: " " }] },
    { text: "Keep the old API?" },
  ];
  assert.equal((await report({ kind: "question", message: "Two things.", questions })).json.result.isError, false);
  assert.deepEqual(calls, [
    ["report", "agent-1", {
      kind: "question",
      message: "Two things.",
      questions: [
        { text: "Which DB?", recommended: "Postgres", options: [{ label: "Postgres", description: "We run it already" }, { label: "SQLite", description: null }] },
        { text: "Keep the old API?", recommended: null, options: [] },
      ],
    }],
  ]);
});

test("report_outcome refuses a questions list with another kind, and takes an empty one", async (t) => {
  const { mcp, calls, rpc } = await setup();
  t.after(() => mcp.close());
  const report = async (args: unknown) => (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: args } }, "agent-1")).json.result;
  const refused = await report({ kind: "done", message: "Plan", questions: [{ text: "Which DB?" }] });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /kind `question`/);
  assert.match(refused.content[0].text, /leave `questions` out/);
  assert.deepEqual(calls, []);
  assert.equal((await report({ kind: "done", message: "Plan", questions: [] })).isError, false);
  assert.deepEqual(calls, [["report", "agent-1", { kind: "done", message: "Plan" }]]);
});

test("create_task refuses a prompt without start: true, and a start that isn't a boolean, filing nothing", async (t) => {
  const { mcp, calls, createTask } = await setup();
  t.after(() => mcp.close());
  const base = { title: "Retry", description: "Why." };
  for (const args of [{ ...base, prompt: "Go" }, { ...base, prompt: "Go", start: false }]) {
    const result = (await createTask(args, "agent-1")).json.result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /`prompt` only goes with `start: true`/);
  }
  const result = (await createTask({ ...base, start: "true" }, "agent-1")).json.result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /`start` is a boolean: true/);
  assert.deepEqual(calls, []);
});

test("report_outcome refuses questions it can't show, and records nothing", async (t) => {
  const { mcp, calls, rpc } = await setup();
  t.after(() => mcp.close());
  const report = async (questions: unknown) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: { kind: "question", message: "", questions } } }, "agent-1")).json.result;
  const eleven = Array.from({ length: 11 }, (_, i) => ({ text: `Question ${i + 1}?` }));
  for (const [questions, why] of [[eleven, /at most 10/], [[{ text: "  " }], /text/], ["Which DB?", /list/], [[{ text: "Which DB?", options: [{ label: "" }] }], /label/], [[{ text: "Which DB?", recommended: "Postgres", options: [{ label: "Postgres" }, { label: "SQLite" }] }], /mark the recommended option with `recommended: true`/], [[{ text: "Which DB?", options: [{ label: "Postgres", recommended: true }, { label: "SQLite", recommended: true }] }], /only one option/]] as const) {
    const result = await report(questions);
    assert.equal(result.isError, true, String(why));
    assert.match(result.content[0].text, why);
  }
  assert.deepEqual(calls, []);
});

test("report_outcome refuses suggested follow-ups it can't file, and records nothing", async (t) => {
  const { mcp, calls, rpc } = await setup();
  t.after(() => mcp.close());
  const report = async (suggestions: unknown) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: { kind: "done", message: "Built.", suggestions } } }, "agent-1")).json.result;
  const six = Array.from({ length: 6 }, (_, i) => ({ title: `Idea ${i + 1}`, description: "Why." }));
  for (const [suggestions, why] of [[six, /at most 5/], [[{ description: "Why." }], /no title/], [[{ title: "x".repeat(121), description: "Why." }], /120/], [[{ title: "Retry", description: " " }], /description/], [[{ title: "Retry", description: "Why.", track: "nope" }], /Unknown track "nope"/]] as const) {
    const result = await report(suggestions);
    assert.equal(result.isError, true, String(why));
    assert.match(result.content[0].text, why);
  }
  assert.deepEqual(calls, []);
});

test("report_outcome passes suggested follow-ups on with any kind", async (t) => {
  const { mcp, calls, rpc } = await setup();
  t.after(() => mcp.close());
  const suggestions = [{ title: "Retry imports", description: "Imports fail once a day.", track: "quick" }];
  for (const kind of ["done", "question"]) {
    await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: { kind, message: "Built.", suggestions } } }, "agent-1");
  }
  const expected = [{ title: "Retry imports", description: "Imports fail once a day.", trackId: "quick" }];
  assert.deepEqual(calls, [
    ["report", "agent-1", { kind: "done", message: "Built.", suggestions: expected }],
    ["report", "agent-1", { kind: "question", message: "Built.", suggestions: expected }],
  ]);
});

const suggestion = (id: number, title: string, more: Partial<SuggestionView> = {}): SuggestionView => ({
  id, agentId: "agent-1", reportedAt: "2026-10-12T14:03:27.000Z", title, description: "Why.", trackId: null,
  state: "open", filedTaskId: null, filedTaskKey: null, filedOpenable: false, ...more,
});
const s19 = suggestion(19, "FEAT-203: show the full Shared Playlist card on Windows", { state: "filed", filedTaskId: "tsk_212", filedTaskKey: "QUICK-212", filedOpenable: true });
const s20 = suggestion(20, "#103 welcome page: point the Windows installer link", { state: "filed", filedTaskId: "tsk_213", filedTaskKey: "QUICK-213", filedOpenable: true, trackId: "quick" });

test("report_outcome names each skipped repeat and lists the task's suggested follow-ups", async (t) => {
  const { mcp, checks, rpc } = await setup();
  t.after(() => mcp.close());
  const s24 = suggestion(24, "Rate-limit the API");
  checks.push({ skipped: [{ title: "Welcome page (#103): point the Windows link", of: s20 }], held: [], all: [s19, s20, s24] });
  const suggestions = [{ title: "Welcome page (#103): point the Windows link", description: "Why." }, { title: "Rate-limit the API", description: "Why." }];
  const result = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: { kind: "done", message: "Built.", suggestions } } }, "agent-1")).json.result;
  assert.equal(result.isError, false);
  assert.equal(
    result.content[0].text,
    "Recorded.\n" +
      "Skipped “Welcome page (#103): point the Windows link” as a repeat of #20 “#103 welcome page: point the Windows installer link” (filed as QUICK-213).\n" +
      "Stop here: the workflow takes it from this point.\n\n" +
      "The task's suggested follow-ups:\n" +
      "- #19 FEAT-203: show the full Shared Playlist card on Windows: filed QUICK-212\n" +
      "- #20 #103 welcome page: point the Windows installer link (Quick fix): filed QUICK-213\n" +
      "- #24 Rate-limit the API: open",
  );
});

test("report_outcome lists the suggested follow-ups even when none was skipped, and a report without any gets the plain reply", async (t) => {
  const { mcp, checks, rpc } = await setup();
  t.after(() => mcp.close());
  const report = async (kind: string, suggestions?: unknown) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: { kind, message: "Built.", suggestions } } }, "agent-1")).json.result.content[0].text as string;
  checks.push({ skipped: [], held: [], all: [suggestion(1, "Tidy logs")] });
  assert.equal(await report("question", [{ title: "Tidy logs", description: "Why." }]), "Recorded. Stop here and wait for the developer.\n\nThe task's suggested follow-ups:\n- #1 Tidy logs: open");
  assert.equal(await report("done"), "Recorded. Stop here: the workflow takes it from this point.");
  assert.equal(await report("blocked"), "Recorded. Stop here and wait for the developer.");
});

test("report_outcome asks about each held possible repeat before the agent stops", async (t) => {
  const { mcp, calls, checks, rpc } = await setup();
  t.after(() => mcp.close());
  checks.push({ skipped: [], held: [{ title: "Extension: full Shared Playlist card on Windows", of: s19 }], all: [s19, s20] });
  const suggestions = [{ title: "Extension: full Shared Playlist card on Windows", description: "Why.", distinct: false }];
  const text = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: { kind: "done", message: "Built.", suggestions } } }, "agent-1")).json.result.content[0].text as string;
  assert.ok(
    text.startsWith(
      "Recorded.\n" +
        "Not added: is “Extension: full Shared Playlist card on Windows” the same as #19 “FEAT-203: show the full Shared Playlist card on Windows” (filed as QUICK-212)? " +
        "If not, call report_outcome again with the same kind and only that suggestion, marked distinct: true, and leave the message out: your report keeps its message and questions. If it is the same, leave it: it's dropped.\n" +
        "Once you've settled these, stop here: the workflow takes it from this point.\n\n" +
        "The task's suggested follow-ups:\n- #19 ",
    ),
    text,
  );

  await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: { kind: "done", message: "Built.", suggestions: [{ ...suggestions[0], distinct: true }] } } }, "agent-1");
  assert.deepEqual(calls.at(-1), ["report", "agent-1", { kind: "done", message: "Built.", suggestions: [{ title: "Extension: full Shared Playlist card on Windows", description: "Why.", trackId: null, distinct: true }] }]);
});

test("report_outcome needs only a kind: a question with its list needs no message, and a blank one goes on for the tracker to judge", async (t) => {
  const { mcp, calls, rpc } = await setup();
  t.after(() => mcp.close());
  const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json.result.tools as { name: string; inputSchema: { required: string[] } }[];
  assert.deepEqual(tools.find((t) => t.name === "report_outcome")!.inputSchema.required, ["kind"]);
  const report = async (args: unknown) => (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_outcome", arguments: args } }, "agent-1")).json.result;
  assert.equal((await report({ kind: "question", questions: [{ text: "Which DB?" }] })).isError, false);
  assert.equal((await report({ kind: "done" })).isError, false);
  assert.deepEqual(calls, [
    ["report", "agent-1", { kind: "question", message: "", questions: [{ text: "Which DB?", recommended: null, options: [] }] }],
    ["report", "agent-1", { kind: "done", message: "" }],
  ]);
});

test("the report tool takes the recommendation as a flag on one option, and says so", async (t) => {
  const { mcp, rpc } = await setup();
  t.after(() => mcp.close());
  type Prop = { type: string; description?: string };
  type Schema = { properties: { questions: { items: { properties: { recommended: Prop; options: { items: { properties: Record<string, Prop> } } } } } } };
  const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json.result.tools as { name: string; description: string; inputSchema: Schema }[];
  const report = tools.find((t) => t.name === "report_outcome")!;
  const question = report.inputSchema.properties.questions.items.properties;
  assert.equal(question.options.items.properties.recommended?.type, "boolean");
  assert.match(question.recommended.description ?? "", /only for a question without options/);
  for (const text of [report.description, OUTCOME_INSTRUCTIONS]) assert.match(text, /`recommended: true`/);
});

test("the report tool and the outcome instructions tell the agent to read the reply before ending its turn", async (t) => {
  const { mcp, rpc } = await setup();
  t.after(() => mcp.close());
  const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json.result.tools as { name: string; description: string; inputSchema: { properties: { suggestions: { items: { properties: Record<string, { type: string }> } } } } }[];
  const report = tools.find((t) => t.name === "report_outcome")!;
  assert.equal(report.inputSchema.properties.suggestions.items.properties.distinct?.type, "boolean");
  for (const text of [report.description, OUTCOME_INSTRUCTIONS]) {
    assert.doesNotMatch(text, /Call once/);
    assert.match(text, /read the reply: if it asks about your suggestions, act on it before ending your turn/);
  }
});

test("requests without the secret are refused", async (t) => {
  const { mcp, rpc, server } = await setup();
  t.after(() => mcp.close());
  const res = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "agent-1", server.url.replace(/s=[^&]+/, "s=wrong"));
  assert.equal(res.status, 404);
});

test("port and secret survive a restart", async () => {
  const { store, mcp, server } = await setup();
  await mcp.close();
  const again = await startMcpServer(store, builtinTracks, { reportOutcome: () => null, updateTask: async () => ({ key: "", title: "", version: 0 }), archiveTask: async () => ({ key: "", title: "", already: false }), createTask: async () => ({ id: "", key: "", title: "", trackName: "", projectName: "" }), getTask: () => null, listTasks: async () => ({ scope: { projectName: null, fellBack: false }, rows: [], total: 0 }), listNeedsYou: async () => ({ scope: { projectName: null, fellBack: false }, rows: [] }), attachFile: async () => ({ name: "", ref: "" }), startTask: async () => ({ key: "", title: "", stepName: "", error: null }), closeResearch: async () => ({ key: "", title: "", suggestions: [] }) }, () => {});
  assert.equal(again.attachmentFor("task").mcpServers[MCP_SERVER_NAME]!.url, server.url);
  await again.close();
});

test("a plugin disposed while the MCP server starts doesn't take the port with it", async (t) => {
  const noop: McpToolHandlers = { reportOutcome: () => null, updateTask: async () => ({ key: "", title: "", version: 0 }), archiveTask: async () => ({ key: "", title: "", already: false }), createTask: async () => ({ id: "", key: "", title: "", trackName: "", projectName: "" }), getTask: () => null, listTasks: async () => ({ scope: { projectName: null, fellBack: false }, rows: [], total: 0 }), listNeedsYou: async () => ({ scope: { projectName: null, fellBack: false }, rows: [] }), attachFile: async () => ({ name: "", ref: "" }), startTask: async () => ({ key: "", title: "", stepName: "", error: null }), closeResearch: async () => ({ key: "", title: "", suggestions: [] }) };
  const dir = mkdtempSync(join(tmpdir(), "wt-mcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "tracker.db");
  const firstDb = new DatabaseSync(file);
  const first = await startMcpServer(new Store(firstDb, builtinTracks), builtinTracks, noop, () => {});
  const agentUrl = first.attachmentFor("task").mcpServers[MCP_SERVER_NAME]!.url;
  await first.close();
  firstDb.close();

  // dispose() closes the database right after contribute() returns, before listen() calls back.
  const db = new DatabaseSync(file);
  const starting = startMcpServer(new Store(db, builtinTracks), builtinTracks, noop, () => {});
  db.close();
  await assert.rejects(starting);

  const againDb = new DatabaseSync(file);
  const again = await startMcpServer(new Store(againDb, builtinTracks), builtinTracks, noop, () => {});
  assert.equal(again.attachmentFor("task").mcpServers[MCP_SERVER_NAME]!.url, agentUrl);
  await again.close();
  againDb.close();
});

test("the port is still reclaimed when the previous instance lets go of it a moment late", async () => {
  // A reload that lands mid-startup: the disposed instance only closes its server after its own listen() calls back.
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks);
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
  const port = (holder.address() as AddressInfo).port;
  store.setMeta("mcp.port", String(port));
  setTimeout(() => holder.close(), 50);
  const mcp = await startMcpServer(store, builtinTracks, { reportOutcome: () => null, updateTask: async () => ({ key: "", title: "", version: 0 }), archiveTask: async () => ({ key: "", title: "", already: false }), createTask: async () => ({ id: "", key: "", title: "", trackName: "", projectName: "" }), getTask: () => null, listTasks: async () => ({ scope: { projectName: null, fellBack: false }, rows: [], total: 0 }), listNeedsYou: async () => ({ scope: { projectName: null, fellBack: false }, rows: [] }), attachFile: async () => ({ name: "", ref: "" }), startTask: async () => ({ key: "", title: "", stepName: "", error: null }), closeResearch: async () => ({ key: "", title: "", suggestions: [] }) }, () => {});
  await mcp.close();
  assert.equal(store.meta("mcp.port"), String(port));
});

test("attach_file attaches through the handler and answers with the reference for the report", async (t) => {
  const { mcp, calls, rpc } = await setup();
  t.after(() => mcp.close());
  const attach = (args: unknown) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "attach_file", arguments: args } }, "agent-qa");
  const done = await attach({ path: ".qa/videos/x.webm", name: "QA video, round 1.webm" });
  assert.equal(done.json.result.isError, false);
  assert.match(done.json.result.content[0].text, /Attached as `attachment:QA%20video%2C%20round%201\.webm`\. Reference it in your report/);
  assert.deepEqual(calls, [["attach", "agent-qa", { path: ".qa/videos/x.webm", name: "QA video, round 1.webm" }]]);
  assert.equal((await attach({ path: "/etc/passwd" })).json.result.isError, true, "refused by the handler");
  assert.equal((await attach({})).json.result.isError, true, "no path");
});

test("other agents see every tool but report_outcome and attach_file, and only those are preapproved", async (t) => {
  const { mcp, rpc, server, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const tools = async (url: string) => (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "agent-1", url)).json.result.tools as { name: string; description: string }[];
  const names = async (url: string) => (await tools(url)).map((t) => t.name);
  const shared = ["create_task", "get_task", "list_tasks", "list_needs_you", "update_task", "archive_task", "start_task", "close_research"];
  assert.deepEqual(await names(sessionUrl), shared);
  assert.deepEqual(await names(server.url.replace("&scope=task", "")), [...shared, "report_outcome", "attach_file"], "unscoped URLs are task URLs");
  assert.deepEqual(mcp.attachmentFor("session").toolPolicy.preapproved.map((p) => p.tool), shared);
  assert.deepEqual(mcp.attachmentFor("task").toolPolicy.preapproved.map((p) => p.tool), [...shared, "report_outcome", "attach_file"]);
  const update = (await tools(sessionUrl)).find((t) => t.name === "update_task")!;
  assert.match(update.description, /only when the developer asks/);
  const archive = (await tools(sessionUrl)).find((t) => t.name === "archive_task")!;
  assert.match(archive.description, /only when the developer asks/);
  assert.match(archive.description, /can't unarchive or delete/);
  const call = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "report_outcome", arguments: { kind: "done", message: "x" } } }, "agent-1", sessionUrl);
  assert.equal(call.json.result.isError, true);
});

test("create_task lists the tracks and files through the handler", async (t) => {
  const { mcp, rpc, calls, sessionUrl, createTask } = await setup();
  t.after(() => mcp.close());
  const tools = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "agent-1", sessionUrl);
  const tool = tools.json.result.tools[0];
  for (const track of builtinTracks.list()) assert.match(tool.description, new RegExp(`- ${track.id}: `));
  assert.ok(tool.description.includes("Before filing, call `list_tasks` (with `text`) to check the board doesn't already have it."), tool.description);
  assert.ok(tool.description.includes("Only call this when the developer asks"), "the ask-first rule stays");
  assert.equal(tool.inputSchema.properties.track.enum, undefined, "a name works too, so there's no id-only enum");
  assert.equal(tool.inputSchema.properties.track.description, `A track id or name: ${builtinTracks.list().map((t) => `${t.id} (${t.name})`).join(", ")}.`);

  const call = await createTask({ title: "  Retry imports  ", description: "Imports fail on 429s; see server/import.ts.", track: "quick" }, "agent-1");
  assert.equal(call.json.result.isError, false);
  assert.match(call.json.result.content[0].text, /Filed FEAT-12 “Retry imports” in Feature · Backlog for repo/);
  assert.deepEqual(calls, [["create", "agent-1", { title: "Retry imports", description: "Imports fail on 429s; see server/import.ts.", track: "quick", project: undefined }]]);
});

test("create_task rejects bad input as tool results", async (t) => {
  const { mcp, calls, createTask } = await setup();
  t.after(() => mcp.close());
  const error = async (args: unknown, agentId: string | null = "agent-1") => {
    const result = (await createTask(args, agentId ?? undefined)).json.result;
    assert.equal(result.isError, true, JSON.stringify(args));
    return result.content[0].text as string;
  };
  await error({ title: " ", description: "x" });
  await error({ title: "x".repeat(121), description: "x" });
  await error({ title: "x", description: "" });
  assert.match(await error({ title: "x", description: "y", track: "nope" }), /feature/);
  assert.match(await error({ title: "x", description: "y", project: "nowhere" }), /Unknown project/);
  assert.doesNotMatch(await error({ title: "x", description: "y" }, null), /outcome/);
  assert.deepEqual(calls, []);
});

test("an oversized request body is cut off instead of buffered to the end", async (t) => {
  const { mcp, server } = await setup();
  t.after(() => mcp.close());
  // The body never ends, so only the server dropping the connection settles this.
  const closed = new Promise<void>((resolve) => {
    const req = request(server.url, { method: "POST", headers: { "content-type": "application/json" } });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    req.write("x".repeat(1_500_000));
  });
  await closed;
});

test("get_task answers with the card, where it stands, its PR and the latest report", async (t) => {
  const { mcp, rpc, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const getTask = async (task: unknown, agentId?: string) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task", arguments: { task } } }, agentId, sessionUrl)).json.result;
  const result = await getTask("FEAT-12", "agent-1");
  assert.equal(result.isError, false);
  const text = result.content[0].text as string;
  for (const part of ["FEAT-12 “Retry imports”", "Feature · Review · Agent working", "Project: repo", "PR #42 (draft): https://github.com/o/r/pull/42", "Definition (version 3):\nImports fail on 429s.", "Latest report (Build, done):\nAdded a retry with backoff."]) {
    assert.ok(text.includes(part), `${part}\n---\n${text}`);
  }
  for (const ref of ["12", "#12", "feat-12", "tsk_12"]) assert.equal((await getTask(ref, "agent-1")).content[0].text, text, ref);
  assert.equal((await getTask("FEAT-12")).isError, false, "a lookup doesn't need to know who's asking");
  assert.doesNotMatch(text, /not BUG/);
  assert.match((await getTask("BUG-12", "agent-1")).content[0].text, /^BUG-12 is FEAT-12: /);
});

test("get_task lists the latest report's questions, with recommended answers and options, before its message", async (t) => {
  const latestOutcome = {
    stepName: "Define",
    kind: "question" as const,
    message: "Before I plan:",
    questions: [
      { text: "Which DB?", recommended: "Postgres", options: [{ label: "Postgres", description: "We run it already" }, { label: "SQLite", description: null }] },
      { text: "Keep the old API?", recommended: null, options: [] },
    ],
  };
  const { mcp, rpc, sessionUrl } = await setup(builtinTracks, { ...summary, latestOutcome });
  t.after(() => mcp.close());
  const text = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task", arguments: { task: "FEAT-12" } } }, "agent-1", sessionUrl)).json.result.content[0].text as string;
  assert.ok(
    text.endsWith(
      "Latest report (Define, question):\n" +
        "1. Which DB?\n   Recommended: Postgres\n   - Postgres: We run it already\n   - SQLite\n" +
        "2. Keep the old API?\n\n" +
        "Before I plan:",
    ),
    text,
  );
});

test("get_task says whose follow-up a task is and lists its suggested follow-ups in every state", async (t) => {
  const { mcp, rpc, sessionUrl } = await setup(builtinTracks, {
    ...summary,
    originKey: "FEAT-3",
    suggestions: [
      { id: 1, title: "Tidy logs", state: "open", filedTaskKey: null, trackName: null },
      { id: 2, title: "Rate-limit retries", state: "filed", filedTaskKey: "QUICK-9", trackName: "Quick" },
      { id: 3, title: "Rename the step", state: "dismissed", filedTaskKey: null, trackName: null },
    ],
  });
  t.after(() => mcp.close());
  const text = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task", arguments: { task: "FEAT-12" } } }, "agent-1", sessionUrl)).json.result.content[0].text as string;
  assert.ok(text.includes("Follow-up of FEAT-3"), text);
  assert.ok(text.includes("Suggested follow-ups:\n- #1 Tidy logs: open\n- #2 Rate-limit retries (Quick): filed QUICK-9\n- #3 Rename the step: dismissed"), text);
  assert.ok(!text.includes("Open suggested"), text);
});

test("the report and filing guardrails point unattended agents to suggestions", async (t) => {
  const { mcp, rpc } = await setup();
  t.after(() => mcp.close());
  const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json.result.tools as { name: string; description: string }[];
  const create = tools.find((t) => t.name === "create_task")!.description;
  for (const text of [tools.find((t) => t.name === "report_outcome")!.description, create, OUTCOME_INSTRUCTIONS]) {
    assert.match(text, /`suggestions`/);
    assert.doesNotMatch(text, /in your (reported )?outcome( message)? instead/);
    assert.doesNotMatch(text, /unless the developer asks for it in this session/);
  }
  for (const text of [create, OUTCOME_INSTRUCTIONS]) assert.match(text, /becomes a suggested follow-up on (this|its) task/);
  assert.match(create, /`start` and `pr` are refused/);
  assert.match(create, /subagents of a session the developer drives file in Backlog/);
});

test("an unattended agent's create_task answers that it was added as a suggested follow-up, naming repeats and possible repeats", async (t) => {
  const { mcp, calls, checks, createTask } = await setup();
  t.after(() => mcp.close());
  const reply = async (title: string) => (await createTask({ title, description: "Why." }, "step-agent")).json.result.content[0].text as string;
  assert.equal(
    await reply("Rate-limit the API"),
    "Added “Rate-limit the API” as a suggested follow-up on FEAT-1, not filed: this session runs unattended. The developer files it with one click. Carry on with your own work.\n\n" +
      "The task's suggested follow-ups:\n- #24 Rate-limit the API: open",
  );
  checks.push({ skipped: [{ title: "Welcome page (#103): point the Windows link", of: s20 }], held: [], all: [s19, s20] });
  assert.match(await reply("Welcome page (#103): point the Windows link"), /^Skipped “Welcome page \(#103\): point the Windows link” as a repeat of #20 .*\(filed as QUICK-213\)\.\n/);
  checks.push({ skipped: [], held: [{ title: "Extension: full Shared Playlist card on Windows", of: s19 }], all: [s19, s20] });
  assert.match(
    await reply("Extension: full Shared Playlist card on Windows"),
    /^Not added: is “Extension: full Shared Playlist card on Windows” the same as #19 .*\? If not, call create_task again with the same title and description, marked distinct: true\. If it is the same, leave it: it's dropped\.\n/,
  );
  await createTask({ title: "Extension: full Shared Playlist card on Windows", description: "Why.", distinct: true }, "step-agent");
  assert.deepEqual(calls.at(-1), ["create", "step-agent", { title: "Extension: full Shared Playlist card on Windows", description: "Why.", track: undefined, project: undefined, distinct: true }]);
});

test("create_task describes the default track by what its first step does, not by a column name", async (t) => {
  const { mcp, rpc } = await setup();
  t.after(() => mcp.close());
  const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json.result.tools as { name: string; description: string }[];
  const text = tools.find((t) => t.name === "create_task")!.description;
  assert.ok(text.includes("`track` (default `feature`, whose first step refines a short card):"), text);
  assert.doesNotMatch(text, /Grilling|Define step/);
});

test("get_task says what a key looks like when it can't find one", async (t) => {
  const { mcp, rpc, sessionUrl } = await setup();
  t.after(() => mcp.close());
  for (const task of ["FEAT-99", "garbage", "", undefined]) {
    const result = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task", arguments: { task } } }, "agent-1", sessionUrl)).json.result;
    assert.equal(result.isError, true, String(task));
    assert.match(result.content[0].text, /FEAT-12/, String(task));
  }
});

test("create_task lists a new track at once, without a restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  const { mcp, rpc, sessionUrl } = await setup(new TrackRegistry(dir));
  t.after(() => mcp.close());
  const trackField = async () => (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "agent-1", sessionUrl)).json.result.tools[0].inputSchema.properties.track.description as string;
  assert.doesNotMatch(await trackField(), /docs/);
  writeFileSync(join(dir, "docs.yaml"), "id: docs\nname: Docs\ncolumns:\n  - { id: work, name: Work, exit: human }\n");
  assert.match(await trackField(), /, docs \(Docs\)\.$/);
});

test("with Feature deleted, create_task defaults to the first track and rejects feature", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tracks-"));
  const registry = new TrackRegistry(dir);
  registry.delete("feature", "none");
  const { mcp, rpc, sessionUrl, createTask } = await setup(registry);
  t.after(() => mcp.close());
  const tool = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "agent-1", sessionUrl)).json.result.tools[0];
  assert.match(tool.description, /`track` \(default `quick`\)/);
  assert.doesNotMatch(tool.description, /- feature: /);
  const call = await createTask({ title: "x", description: "y", track: "feature" }, "agent-1");
  assert.equal(call.json.result.isError, true);
  assert.match(call.json.result.content[0].text, /Unknown track "feature"/);
});

test("question instructions ask the agent to write the same numbered questions in the session", async (t) => {
  const { mcp, rpc } = await setup();
  t.after(() => mcp.close());
  const tools = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const report = tools.json.result.tools.find((t: { name: string }) => t.name === "report_outcome");
  // The session's reply must match the tracker's list, so the developer can find a question in either place.
  for (const text of [report.description, OUTCOME_INSTRUCTIONS]) {
    assert.match(text, /in your last message in the session, write the same questions, numbered in the same order, with the same wording, recommended answers and options/);
  }
});

test("list_tasks passes the filter and the agent id on, with the limit defaulted to 50 and capped at 200", async (t) => {
  const { mcp, calls, listTasks } = await setup();
  t.after(() => mcp.close());
  assert.equal((await listTasks({}, "agent-1")).isError, false);
  assert.equal((await listTasks({ project: " all ", step: "Review", track: "feature", text: " retry ", limit: 500 })).isError, false, "no agent id needed");
  assert.equal((await listTasks({ project: " ", limit: 0 }, "agent-1")).isError, false);
  assert.deepEqual(calls, [
    ["list", "agent-1", { project: undefined, step: undefined, track: undefined, text: undefined, limit: 50 }],
    ["list", null, { project: "all", step: "Review", track: "feature", text: "retry", limit: 200 }],
    ["list", "agent-1", { project: undefined, step: undefined, track: undefined, text: undefined, limit: 1 }],
  ]);
  assert.equal((await listTasks({ limit: "many" }, "agent-1")).isError, true);
  const unknown = await listTasks({ step: "nope" }, "agent-1");
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0]!.text, /Unknown step "nope"\. Steps: Backlog/);
});

test("list_tasks answers with a header and one get_task-style line per task", async (t) => {
  const noPr = { ...row, key: "BUG-7", title: "Crash on start", trackName: "Bug fix", stepName: "Backlog", pr: null };
  const { mcp, listTasks } = await setup(builtinTracks, summary, { scope: { projectName: "repo", fellBack: false }, rows: [row, noPr], total: 2 });
  t.after(() => mcp.close());
  assert.equal(
    (await listTasks({}, "agent-1")).content[0]!.text,
    "Tasks in repo · not in Done: 2\n" +
      "FEAT-12 “Retry imports” · Feature › Review · PR #42 (open) · created 2026-10-11 · updated 2026-10-12 14:03 UTC\n" +
      "BUG-7 “Crash on start” · Bug fix › Backlog · created 2026-10-11 · updated 2026-10-12 14:03 UTC",
  );
  assert.match((await listTasks({ step: "all", track: "bugfix", text: "crash" }, "agent-1")).content[0]!.text, /^Tasks in repo · all steps · track bugfix · matching "crash": 2\n/);
  assert.match((await listTasks({ step: "Review" }, "agent-1")).content[0]!.text, /^Tasks in repo · step Review: 2\n/);
});

test("list_tasks names each row's project when it lists several, and says when it fell back to every project", async (t) => {
  const { mcp, listTasks } = await setup(builtinTracks, summary, { scope: { projectName: null, fellBack: true }, rows: [row], total: 1 });
  t.after(() => mcp.close());
  assert.equal(
    (await listTasks({})).content[0]!.text,
    "Couldn't tell which project this session belongs to, so this lists every project. Pass `project` to narrow it.\n" +
      "Tasks in all projects · not in Done: 1\n" +
      "FEAT-12 “Retry imports” · project repo · Feature › Review · PR #42 (open) · created 2026-10-11 · updated 2026-10-12 14:03 UTC",
  );
});

test("list_tasks says how many matched when the limit cuts the list", async (t) => {
  const { mcp, listTasks } = await setup(builtinTracks, summary, { scope: { projectName: "repo", fellBack: false }, rows: [row], total: 132 });
  t.after(() => mcp.close());
  const text = (await listTasks({ limit: 1 }, "agent-1")).content[0]!.text;
  assert.ok(text.endsWith("\nShowing 1 of 132. Narrow with text, step or track, or raise limit (at most 200)."), text);
});

test("an empty list names the defaults that may hide the task", async (t) => {
  const { mcp, listTasks } = await setup(builtinTracks, summary, { scope: { projectName: "repo", fellBack: false }, rows: [], total: 0 });
  t.after(() => mcp.close());
  assert.equal(
    (await listTasks({ text: "retry" }, "agent-1")).content[0]!.text,
    'Tasks in repo · not in Done · matching "retry": 0\nNo tasks match. Done isn\'t included (step: all); archived tasks aren\'t included (step: archived); only repo is listed (project: all).',
  );
  assert.equal((await listTasks({ step: "all" }, "agent-1")).content[0]!.text, "Tasks in repo · all steps: 0\nNo tasks match. Archived tasks aren't included (step: archived); only repo is listed (project: all).");
});

test("list_tasks filters by step and refuses the old column argument, pointing to step", async (t) => {
  const { mcp, calls, rpc, listTasks } = await setup();
  t.after(() => mcp.close());
  const tools = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const list = tools.json.result.tools.find((tool: { name: string }) => tool.name === "list_tasks") as { inputSchema: { properties: Record<string, unknown> } };
  assert.ok("step" in list.inputSchema.properties);
  assert.ok(!("column" in list.inputSchema.properties));
  const old = await listTasks({ column: "Review" }, "agent-1");
  assert.deepEqual([old.isError, old.content[0]!.text], [true, "list_tasks has no column parameter: filter by step"]);
  assert.deepEqual(calls, []);
});

test("update_task passes the task key on and answers with the real key", async (t) => {
  const { mcp, rpc, calls, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const update = async (args: unknown) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_task", arguments: args } }, "agent-1", sessionUrl)).json.result as { isError: boolean; content: { text: string }[] };
  const updated = await update({ task: "BUG-12", title: "Retry imports on 429" });
  assert.equal(updated.isError, false);
  assert.equal(updated.content[0]!.text, "BUG-12 is FEAT-12: task numbers are shared by every track, so the number decides.\n\nUpdated FEAT-12 “Retry imports on 429”: the card is at version 4.");
  assert.deepEqual(calls, [["update", "agent-1", { task: "BUG-12", title: "Retry imports on 429", description: undefined }]]);
  assert.equal((await update({ task: "FEAT-12", description: "x", version: 3 })).content[0]!.text, "Updated FEAT-12 “Retry imports”: the card is at version 4.");
  assert.deepEqual(calls.at(-1), ["update", "agent-1", { task: "FEAT-12", title: undefined, description: "x", version: 3 }]);
  const notANumber = await update({ task: "FEAT-12", description: "x", version: "3" });
  assert.equal(notANumber.isError, true);
  assert.match(notANumber.content[0]!.text, /`version` is a whole number/);
  const long = await update({ task: "FEAT-12", title: "x".repeat(121) });
  assert.equal(long.isError, true);
  assert.match(long.content[0]!.text, /at most 120 characters/);
  assert.equal((await update({ task: "garbage", title: "x" })).isError, true);
  assert.equal(calls.length, 2, "refused before the handler");
  const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "agent-1", sessionUrl)).json.result.tools as { name: string; inputSchema: { properties: Record<string, { type: string }> } }[];
  assert.equal(tools.find((t) => t.name === "update_task")!.inputSchema.properties.version?.type, "integer");
});

test("archive_task archives through the handler by key, says when it already was, and passes refusals on", async (t) => {
  const { mcp, rpc, calls, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const archive = async (args: unknown) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "archive_task", arguments: args } }, "agent-1", sessionUrl)).json.result as { isError: boolean; content: { text: string }[] };
  const done = await archive({ task: "BUG-12" });
  assert.equal(done.isError, false);
  assert.equal(done.content[0]!.text, "BUG-12 is FEAT-12: task numbers are shared by every track, so the number decides.\n\nArchived FEAT-12 “Retry imports”: it's off the board, with its card, history and number kept. Only the developer can unarchive it.");
  assert.equal((await archive({ task: "FEAT-9" })).content[0]!.text, "FEAT-12 “Retry imports” was already archived.");
  const refused = await archive({ task: "FEAT-3" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /Wait for it to finish/);
  assert.equal((await archive({})).isError, true);
  assert.equal((await archive({ task: "garbage" })).isError, true);
  assert.deepEqual(calls.map((c) => (c as unknown[])[2]), ["BUG-12", "FEAT-9", "FEAT-3"]);
});

test("get_task says when a task is archived, and still shows its card", async (t) => {
  const { mcp, rpc, sessionUrl } = await setup(builtinTracks, { ...summary, archivedAt: "2026-10-02T10:00:00.000Z" });
  t.after(() => mcp.close());
  const text = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_task", arguments: { task: "FEAT-12" } } }, "agent-1", sessionUrl)).json.result.content[0].text as string;
  assert.ok(text.includes("\nArchived 2026-10-02: off the board. Only the developer can unarchive it.\n"), text);
  assert.ok(text.includes("Imports fail on 429s."));
});

test("list_needs_you passes the project and include_parked on, and needs no agent id", async (t) => {
  const { mcp, calls, listNeedsYou } = await setup();
  t.after(() => mcp.close());
  assert.equal((await listNeedsYou({}, "agent-1")).isError, false);
  assert.equal((await listNeedsYou({ project: " all ", include_parked: true })).isError, false);
  assert.deepEqual(calls, [
    ["needs-you", "agent-1", { project: undefined, includeParked: false }],
    ["needs-you", null, { project: "all", includeParked: true }],
  ]);
  assert.equal((await listNeedsYou({ include_parked: "yes" }, "agent-1")).isError, true);
});

test("list_needs_you answers with a header and one line per task: reason, wait, questions and PR", async (t) => {
  const asking = { ...waiting, key: "BUG-7", title: "Crash on start", trackName: "Bug fix", stepName: "Diagnose", reason: "Question", waited: "just now", questions: 2, pr: null, parked: true };
  const { mcp, listNeedsYou } = await setup(builtinTracks, summary, undefined, { scope: { projectName: "repo", fellBack: false }, rows: [waiting, asking] });
  t.after(() => mcp.close());
  assert.equal(
    (await listNeedsYou({ include_parked: true }, "agent-1")).content[0]!.text,
    "Needs you in repo, parked included: 2\n" +
      "FEAT-12 “Retry imports” · Feature › Plan · Approval · waiting 3h ago · PR #42 (draft)\n" +
      "BUG-7 “Crash on start” · Bug fix › Diagnose · Question · waiting just now · 2 questions pending · parked",
  );
});

test("list_needs_you names each row's project across projects, and says when nothing waits on you", async (t) => {
  const { mcp, listNeedsYou } = await setup(builtinTracks, summary, undefined, { scope: { projectName: null, fellBack: true }, rows: [{ ...waiting, waited: null, questions: 1, pr: null }] });
  t.after(() => mcp.close());
  assert.equal(
    (await listNeedsYou({})).content[0]!.text,
    "Couldn't tell which project this session belongs to, so this lists every project. Pass `project` to narrow it.\n" +
      "Needs you in all projects: 1\n" +
      "FEAT-12 “Retry imports” · project repo · Feature › Plan · Approval · 1 question pending",
  );
  const empty = await setup(builtinTracks, summary, undefined, { scope: { projectName: "repo", fellBack: false }, rows: [] });
  t.after(() => empty.mcp.close());
  assert.equal((await empty.listNeedsYou({}, "agent-1")).content[0]!.text, "Needs you in repo: 0\nNothing waits on you. Parked tasks aren't included (include_parked: true).");
});

test("list_tasks ends a Done row a bot closed with who closed it and the outcome", async (t) => {
  const { mcp, listTasks } = await setup(builtinTracks, summary, { scope: { projectName: "repo", fellBack: false }, rows: [{ ...row, closed: "Closed by CrateCheck Lead: Use SQLite" }], total: 1 });
  t.after(() => mcp.close());
  assert.ok((await listTasks({ step: "done" }, "agent-1")).content[0]!.text.endsWith(" UTC · closed by CrateCheck Lead: Use SQLite"));
});

test("list_tasks marks archived rows", async (t) => {
  const { mcp, listTasks } = await setup(builtinTracks, summary, { scope: { projectName: "repo", fellBack: false }, rows: [{ ...row, archived: true }], total: 1 });
  t.after(() => mcp.close());
  assert.equal(
    (await listTasks({ step: "archived" }, "agent-1")).content[0]!.text,
    "Tasks in repo · archived: 1\nFEAT-12 “Retry imports” · Feature › Review · PR #42 (open) · created 2026-10-11 · updated 2026-10-12 14:03 UTC · archived",
  );
});

test("create_task passes start and prompt on and says whether the task started", async (t) => {
  const { mcp, calls, createTask } = await setup();
  t.after(() => mcp.close());
  const reply = async (title: string) =>
    (await createTask({ title, description: "Imports fail on 429s.", start: true, prompt: "Keep it small" }, "agent-1")).json.result.content[0].text as string;
  assert.match(await reply("Retry imports"), /^Filed FEAT-12 “Retry imports” in Feature for repo and started Define\./);
  assert.deepEqual(calls[0], ["create", "agent-1", { title: "Retry imports", description: "Imports fail on 429s.", track: undefined, project: undefined, start: true, prompt: "Keep it small" }]);
  assert.match(await reply("Refused"), /^Only a session you're driving can start work, and step and hook agents run unattended; filed FEAT-12 in Backlog\./);
  assert.match(await reply("Failed"), /^Filed FEAT-12, but Define didn't start: provider offline\./);
});

test("create_task takes a PR to adopt, a positive whole number, and its description says what adopting does", async (t) => {
  const { mcp, rpc, calls, createTask, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "agent-1", sessionUrl)).json.result.tools as { name: string; description: string; inputSchema: { properties: Record<string, { type?: string; description?: string }> } }[];
  const create = tools.find((t) => t.name === "create_task")!;
  assert.equal(create.inputSchema.properties.pr?.type, "integer");
  assert.match(create.description, /`pr`: adopt an open PR/);
  await createTask({ title: "Bump vite", description: "Bump", pr: 205 }, "agent-1");
  assert.deepEqual(calls[0], ["create", "agent-1", { title: "Bump vite", description: "Bump", track: undefined, project: undefined, pr: 205 }]);
  const bad = (await createTask({ title: "Bump vite", description: "Bump", pr: "205" }, "agent-1")).json.result;
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /`pr` must be a PR number/);
  assert.equal(calls.length, 1);
});

test("start_task needs a key, starts through the handler and passes refusals on as tool errors", async (t) => {
  const { mcp, calls, rpc, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const start = async (args: unknown) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_task", arguments: args } }, "agent-1", sessionUrl)).json.result as { isError: boolean; content: { text: string }[] };
  assert.equal((await start({})).isError, true);
  const started = await start({ task: "FEAT-12", prompt: "Keep it small" });
  assert.equal(started.isError, false);
  assert.match(started.content[0]!.text, /^Started FEAT-12 “Retry imports” in Define\./);
  assert.deepEqual(calls[0], ["start", "agent-1", { task: "FEAT-12", prompt: "Keep it small" }]);
  const refused = await start({ task: "FEAT-3" });
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0]!.text, "FEAT-3 is in Build, not Backlog; nothing changed.");
  assert.match((await start({ task: "FEAT-4" })).content[0]!.text, /Define didn't start: provider offline/);
});

test("the start option and start_task say to start only when the developer explicitly asks to start now", async (t) => {
  const { mcp, rpc, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const tools = (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "agent-1", sessionUrl)).json.result.tools as { name: string; description: string; inputSchema: { properties: Record<string, { description?: string }> } }[];
  const create = tools.find((t) => t.name === "create_task")!;
  const startTask = tools.find((t) => t.name === "start_task")!;
  for (const text of [create.inputSchema.properties.start!.description!, startTask.description]) assert.match(text, /only when the developer explicitly asks to start it now/);
});

test("close_research closes through the handler, lists the open follow-ups and passes refusals on as tool errors", async (t) => {
  const { mcp, calls, rpc, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const close = async (args: unknown, agentId?: string) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "close_research", arguments: args } }, agentId, sessionUrl)).json.result as { isError: boolean; content: { text: string }[] };
  const closed = await close({ task: "RES-12", outcome: " Use SQLite\n" }, "lead");
  assert.equal(closed.isError, false);
  assert.match(closed.content[0]!.text, /^Closed RES-12 “Pick a queue”[^]*still open[^]*- #7 Build it \(Feature\): open$/);
  await close({ task: "RES-13", outcome: "x".repeat(200), handed_over: true }, "lead");
  assert.deepEqual(calls, [
    ["close", "lead", { task: "RES-12", outcome: "Use SQLite", handedOver: false }],
    ["close", "lead", { task: "RES-13", outcome: "x".repeat(200), handedOver: true }],
  ]);
  const refused = await close({ task: "RES-3", outcome: "Use SQLite" }, "lead");
  assert.deepEqual([refused.isError, refused.content[0]!.text], [true, "RES-3 is in Research, not Decide; nothing changed."]);
});

test("close_research refuses a bad outcome, key or handed_over, and a call with no agent id, before the handler", async (t) => {
  const { mcp, calls, rpc, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const close = async (args: object, agentId?: string) =>
    (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "close_research", arguments: { task: "RES-12", outcome: "Use SQLite", ...args } } }, agentId, sessionUrl)).json.result as { isError: boolean; content: { text: string }[] };
  for (const [args, why] of [
    [{ outcome: "  " }, /Pass an outcome/],
    [{ outcome: undefined }, /Pass an outcome/],
    [{ outcome: "Use SQLite\nand WAL" }, /one line/],
    [{ outcome: "x".repeat(201) }, /at most 200/],
    [{ task: "nope" }, /isn't a task key/],
    [{ handed_over: "yes" }, /is a boolean/],
  ] as const) {
    const refused = await close(args, "lead");
    assert.equal(refused.isError, true);
    assert.match(refused.content[0]!.text, why);
  }
  assert.match((await close({})).content[0]!.text, /Can't tell which session is calling/);
  assert.deepEqual(calls, []);
});

// --- Caller tokens: Codex sends the x-agent-id header unexpanded, so the URL's caller token names the session ---

test("a call whose URL carries a bound caller token is the token's agent, even with the header Codex sends", async (t) => {
  const { store, mcp, calls, createTask, sessionUrl } = await setup();
  t.after(() => mcp.close());
  store.bindCallerToken("tok-1", "codex-1");
  await createTask({ title: "Retry imports", description: "Imports fail on 429s." }, "${PASEO_AGENT_ID}", `${sessionUrl}&caller=tok-1`);
  assert.deepEqual(calls.map((c) => (c as unknown[]).slice(0, 2)), [["create", "codex-1"]]);
});

test("a missing or unknown caller token without a usable header is today's no-agent-id error", async (t) => {
  const { mcp, calls, createTask, listTasks, sessionUrl } = await setup();
  t.after(() => mcp.close());
  const input = { title: "Retry imports", description: "Imports fail on 429s." };
  const filed = "Can't tell which session is calling (no agent id), so the task can't be filed from here.";
  assert.equal((await createTask(input, undefined, `${sessionUrl}&caller=unknown`)).json.result.content[0].text, filed);
  assert.equal((await createTask(input, "${PASEO_AGENT_ID}")).json.result.content[0].text, filed);
  assert.equal((await listTasks({})).isError, false);
  assert.deepEqual(calls.map((c) => (c as unknown[]).slice(0, 2)), [["list", null]]);
});

test("a known caller token decides over a filled-in header; without a token the header still names the caller", async (t) => {
  const { store, mcp, calls, createTask, sessionUrl } = await setup();
  t.after(() => mcp.close());
  store.bindCallerToken("tok-1", "codex-1");
  const input = { title: "Retry imports", description: "Imports fail on 429s." };
  await createTask(input, "other", `${sessionUrl}&caller=tok-1`);
  await createTask(input, "a1");
  assert.deepEqual(calls.map((c) => (c as unknown[]).slice(0, 2)), [["create", "codex-1"], ["create", "a1"]]);
});

test("an agent with a bound caller token can't be named by the header alone", async (t) => {
  const { store, mcp, calls, createTask, sessionUrl } = await setup();
  t.after(() => mcp.close());
  store.bindCallerToken("tok-1", "codex-1");
  const input = { title: "Retry imports", description: "Imports fail on 429s." };
  await createTask(input, "codex-1");
  await createTask(input, "codex-1", `${sessionUrl}&caller=unknown`);
  await createTask(input, "codex-1", `${sessionUrl}&caller=tok-1`);
  assert.deepEqual(calls.map((c) => (c as unknown[]).slice(0, 2)), [["create", "codex-1"]]);
});

test("a caller token still names its agent after the MCP server restarts on the same database", async () => {
  const { store, mcp, sessionUrl } = await setup();
  store.bindCallerToken("tok-1", "codex-1");
  await mcp.close();
  const seen: (string | null)[] = [];
  const again = await startMcpServer(store, builtinTracks, { reportOutcome: () => null, updateTask: async () => ({ key: "", title: "", version: 0 }), archiveTask: async () => ({ key: "", title: "", already: false }), createTask: async (agentId) => (seen.push(agentId), { id: "", key: "", title: "", trackName: "", projectName: "" }), getTask: () => null, listTasks: async () => ({ scope: { projectName: null, fellBack: false }, rows: [], total: 0 }), listNeedsYou: async () => ({ scope: { projectName: null, fellBack: false }, rows: [] }), attachFile: async () => ({ name: "", ref: "" }), startTask: async () => ({ key: "", title: "", stepName: "", error: null }), closeResearch: async () => ({ key: "", title: "", suggestions: [] }) }, () => {});
  await fetch(`${sessionUrl}&caller=tok-1`, { method: "POST", headers: { "content-type": "application/json", "x-agent-id": "${PASEO_AGENT_ID}" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_task", arguments: { title: "Retry imports", description: "x" } } }) });
  await again.close();
  assert.deepEqual(seen, ["codex-1"]);
});

test("the tool descriptions say step, not column", async (t) => {
  const { mcp, rpc } = await setup();
  t.after(() => mcp.close());
  const tools = (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json.result.tools as { name: string; description: string }[];
  const description = (name: string) => tools.find((tool) => tool.name === name)!.description;
  assert.ok(description("get_task").includes("track, step and status"));
  assert.ok(description("start_task").includes("with the step's prompt and settings"));
  assert.ok(description("start_task").includes("step agents, hook agents and subagents are refused"));
  assert.ok(description("create_task").includes("step and hook agents file nothing"));
  assert.ok(description("create_task").includes("a step or hook agent's call"));
  for (const tool of tools) assert.doesNotMatch(JSON.stringify(tool), /\bcolumns?\b/i, tool.name);
});
