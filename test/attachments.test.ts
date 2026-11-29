import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Attachments, safeName } from "../server/attachments.ts";
import { Store } from "../server/store.ts";
import { newDraftId } from "../client/new-task-draft.ts";
import { MAX_ATTACHMENT_BYTES } from "../shared/attachment-refs.ts";
import type { AttachmentOwner } from "../shared/rpc.ts";
import { builtinTracks } from "./fixtures/templates.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "wt-attach-"));
  const store = new Store(new DatabaseSync(":memory:"), builtinTracks);
  const opened: string[] = [];
  const attachments = new Attachments(dir, store, { opener: async (path) => void opened.push(path) });
  const task = store.createTask({ title: "Import", description: "", trackId: "feature", projectPath: "/repo", projectName: "repo" });
  const owner: AttachmentOwner = { kind: "task", id: task.id };
  return { dir, store, attachments, task, owner, opened };
}

function upload(attachments: Attachments, owner: AttachmentOwner, name: string, content: string | Buffer, chunk = 4) {
  const bytes = Buffer.from(content);
  const id = attachments.beginUpload({ owner, name, size: bytes.length, mime: "text/plain" });
  for (let i = 0, n = 0; i < bytes.length; i += chunk, n++) attachments.appendChunk(id, n, bytes.subarray(i, i + chunk).toString("base64"));
  return attachments.commit(id);
}

test("file names are reduced to one safe segment", () => {
  assert.equal(safeName("../../etc/passwd"), "passwd");
  assert.equal(safeName("C:\\Users\\me\\report.pdf"), "report.pdf");
  assert.equal(safeName("bad\u0000name\n.txt"), "badname.txt");
  assert.throws(() => safeName(".."));
  assert.throws(() => safeName("   "));
  assert.equal(safeName("dir/"), "dir");
  const long = safeName("a".repeat(300) + ".png");
  assert.equal(long.length, 200);
  assert.ok(long.endsWith(".png"));
});

test("an upload in chunks lands under the task with its real name and an event", () => {
  const { dir, store, attachments, task, owner } = setup();
  const view = upload(attachments, owner, "notes.txt", "hello world");
  assert.equal(view.name, "notes.txt");
  assert.equal(view.size, 11);
  assert.equal(readFileSync(join(dir, "attachments", task.id, "notes.txt"), "utf8"), "hello world");
  assert.deepEqual(attachments.files(task.id), [{ name: "notes.txt", path: join(dir, "attachments", task.id, "notes.txt") }]);
  assert.equal(store.events(task.id)[0]!.summary, "Attached notes.txt");
  const read = attachments.read(owner, "notes.txt", 6, 100);
  assert.equal(Buffer.from(read.data, "base64").toString(), "world");
  assert.equal(read.size, 11);
});

test("a taken name gets a numbered suffix", () => {
  const { attachments, owner } = setup();
  assert.equal(upload(attachments, owner, "log.txt", "a").name, "log.txt");
  assert.equal(upload(attachments, owner, "log.txt", "b").name, "log (2).txt");
  assert.equal(upload(attachments, owner, "log.txt", "c").name, "log (3).txt");
  assert.equal(upload(attachments, owner, "Makefile", "d").name, "Makefile");
  assert.equal(upload(attachments, owner, "Makefile", "e").name, "Makefile (2)");
});

test("chunks must arrive in order and add up to the announced size", () => {
  const { attachments, owner } = setup();
  assert.throws(() => attachments.beginUpload({ owner, name: "big.bin", size: MAX_ATTACHMENT_BYTES + 1, mime: "" }), /at most 25 MB/);
  const id = attachments.beginUpload({ owner, name: "a.txt", size: 4, mime: "" });
  assert.throws(() => attachments.appendChunk(id, 1, Buffer.from("ab").toString("base64")), /Expected chunk 0/);
  attachments.appendChunk(id, 0, Buffer.from("ab").toString("base64"));
  assert.throws(() => attachments.commit(id), /incomplete/);
  assert.throws(() => attachments.appendChunk(id, 1, "x"), /Unknown or expired/, "a failed commit drops the upload");
  const over = attachments.beginUpload({ owner, name: "b.txt", size: 2, mime: "" });
  assert.throws(() => attachments.appendChunk(over, 0, Buffer.from("abc").toString("base64")), /bigger than announced/);
  assert.throws(() => attachments.beginUpload({ owner: { kind: "task", id: "tsk_missing" }, name: "x", size: 1, mime: "" }), /Task not found/);
});

test("an upload left idle for an hour is dropped when the next one begins", () => {
  const { dir, store, task, owner } = setup();
  let now = 1_000_000;
  const attachments = new Attachments(dir, store, { now: () => now });
  const idle = attachments.beginUpload({ owner, name: "idle.txt", size: 4, mime: "" });
  const active = attachments.beginUpload({ owner, name: "active.txt", size: 4, mime: "" });
  now += 59 * 60 * 1000;
  attachments.appendChunk(active, 0, Buffer.from("ab").toString("base64"));
  now += 2 * 60 * 1000;
  attachments.beginUpload({ owner, name: "next.txt", size: 1, mime: "" });
  assert.throws(() => attachments.appendChunk(idle, 0, "x"), /Unknown or expired/);
  assert.ok(!existsSync(join(dir, "uploads", `${idle}.part`)));
  attachments.appendChunk(active, 1, Buffer.from("cd").toString("base64"));
  assert.equal(attachments.commit(active).name, "active.txt");
  assert.ok(existsSync(join(dir, "attachments", task.id, "active.txt")));
});

test("renaming moves the file and rewrites references; removing deletes the file and keeps references", () => {
  const { dir, store, attachments, task, owner } = setup();
  upload(attachments, owner, "shot.png", "png");
  upload(attachments, owner, "other.png", "png");
  store.updateTask(task.id, { description: "![s](attachment:shot.png)" });
  assert.equal(attachments.rename(owner, "shot.png", "other.png"), "other (2).png");
  assert.ok(existsSync(join(dir, "attachments", task.id, "other (2).png")));
  assert.ok(!existsSync(join(dir, "attachments", task.id, "shot.png")));
  assert.equal(store.getTask(task.id).description, "![s](attachment:other%20%282%29.png)");
  assert.equal(store.events(task.id)[0]!.summary, "Renamed attachment shot.png → other (2).png");

  attachments.remove(owner, "other (2).png");
  assert.ok(!existsSync(join(dir, "attachments", task.id, "other (2).png")));
  assert.equal(store.getTask(task.id).description, "![s](attachment:other%20%282%29.png)", "the reference stays and renders as missing");
  assert.equal(store.events(task.id)[0]!.summary, "Removed attachment other (2).png");
  assert.throws(() => attachments.read(owner, "other (2).png", 0, 10), /No attachment/);
  assert.throws(() => attachments.read(owner, "../tracker.db", 0, 10), /No attachment|can't be used/);
});

test("open hands the file's path to the OS opener", async () => {
  const { dir, attachments, task, owner, opened } = setup();
  upload(attachments, owner, "spec.pdf", "%PDF");
  await attachments.open(owner, "spec.pdf");
  assert.deepEqual(opened, [join(dir, "attachments", task.id, "spec.pdf")]);
  await assert.rejects(attachments.open(owner, "nope.pdf"));
});

test("draft files move to the task when it's created", () => {
  const { dir, store, attachments, task } = setup();
  const draft: AttachmentOwner = { kind: "draft", id: "drf_abcdefgh12" };
  upload(attachments, draft, "a.txt", "one");
  upload(attachments, draft, "a.txt", "two");
  assert.equal(attachments.rename(draft, "a (2).txt", "b.txt"), "b.txt");
  assert.deepEqual(attachments.list(draft).map((a) => a.name), ["a.txt", "b.txt"]);
  assert.equal(Buffer.from(attachments.read(draft, "b.txt", 0, 10).data, "base64").toString(), "two");

  assert.deepEqual(attachments.adoptDraft(draft.id, task.id), []);
  assert.deepEqual(store.attachments(task.id).map((a) => a.name), ["a.txt", "b.txt"]);
  assert.equal(readFileSync(join(dir, "attachments", task.id, "b.txt"), "utf8"), "two");
  assert.ok(!existsSync(join(dir, "uploads", "drafts", draft.id)));
  assert.deepEqual(attachments.list(draft), []);
  assert.throws(() => attachments.beginUpload({ owner: { kind: "draft", id: "../x" }, name: "x", size: 1, mime: "" }), /Invalid draft/);
});

// Create or Cancel can land while a file is still uploading to the draft. The late commit used to
// recreate the draft folder after it was adopted or discarded, so the file sat there until the sweep.
for (const end of ["adopted", "discarded"] as const) {
  test(`an upload still running when the draft is ${end} fails instead of leaving a draft folder`, () => {
    const { dir, store, attachments, task } = setup();
    const draft: AttachmentOwner = { kind: "draft", id: "drf_abcdefgh12" };
    upload(attachments, draft, "done.txt", "ready");
    const late = attachments.beginUpload({ owner: draft, name: "late.txt", size: 2, mime: "text/plain" });
    attachments.appendChunk(late, 0, Buffer.from("h").toString("base64"));

    if (end === "adopted") attachments.adoptDraft(draft.id, task.id);
    else attachments.discardDraft(draft.id);

    assert.throws(() => attachments.appendChunk(late, 1, Buffer.from("i").toString("base64")), /Unknown or expired upload/);
    assert.throws(() => attachments.commit(late), /Unknown or expired upload/);
    assert.throws(() => attachments.beginUpload({ owner: draft, name: "later.txt", size: 1, mime: "" }), /no longer exists/);
    assert.ok(!existsSync(join(dir, "uploads", "drafts", draft.id)));
    assert.deepEqual(readdirSync(join(dir, "uploads")).filter((f) => f.endsWith(".part")), []);
    assert.deepEqual(store.attachments(task.id).map((a) => a.name), end === "adopted" ? ["done.txt"] : []);
  });
}

test("deleting a task's files removes its folder", () => {
  const { dir, attachments, task, owner } = setup();
  upload(attachments, owner, "a.txt", "x");
  attachments.deleteTaskFiles(task.id);
  assert.ok(!existsSync(join(dir, "attachments", task.id)));
});

test("the startup sweep clears partial uploads, stale drafts and folders of deleted tasks", () => {
  const { dir, attachments, task, owner } = setup();
  upload(attachments, owner, "keep.txt", "x");
  attachments.beginUpload({ owner, name: "partial.txt", size: 10, mime: "" });
  const stale = join(dir, "uploads", "drafts", "drf_stalestale1");
  const fresh = join(dir, "uploads", "drafts", "drf_freshfresh1");
  mkdirSync(stale, { recursive: true });
  mkdirSync(fresh, { recursive: true });
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  utimesSync(stale, old, old);
  mkdirSync(join(dir, "attachments", "tsk_gone"), { recursive: true });
  writeFileSync(join(dir, "attachments", "tsk_gone", "x.txt"), "x");

  let backedUp = 0;
  attachments.sweep(() => {
    assert.ok(existsSync(join(dir, "attachments", "tsk_gone")), "backed up before anything is deleted");
    backedUp++;
    return true;
  });
  assert.equal(backedUp, 1);
  assert.ok(!existsSync(stale));
  assert.ok(existsSync(fresh));
  assert.ok(!existsSync(join(dir, "attachments", "tsk_gone")));
  assert.ok(existsSync(join(dir, "attachments", task.id, "keep.txt")));
  assert.deepEqual(readdirSync(join(dir, "uploads")).filter((f) => f.endsWith(".part")), []);
});

test("the startup sweep keeps orphaned task folders when the backup before it fails", () => {
  const { dir, attachments } = setup();
  mkdirSync(join(dir, "attachments", "tsk_gone"), { recursive: true });
  writeFileSync(join(dir, "attachments", "tsk_gone", "x.txt"), "x");
  assert.throws(() => attachments.sweep(() => false), /kept 1 folders .* backup .* failed/);
  assert.ok(existsSync(join(dir, "attachments", "tsk_gone", "x.txt")));
});

test("the startup sweep doesn't back up when no task folder is orphaned", () => {
  const { attachments, owner } = setup();
  upload(attachments, owner, "keep.txt", "x");
  attachments.sweep(() => assert.fail("no backup without orphans"));
});

test("the New Task form's draft ids are ones the server accepts", () => {
  const { attachments } = setup();
  const draft: AttachmentOwner = { kind: "draft", id: newDraftId() };
  assert.equal(upload(attachments, draft, "notes.txt", "hi").name, "notes.txt");
  assert.deepEqual(attachments.list(draft).map((a) => a.name), ["notes.txt"]);
});

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "wt-workspace-"));
  mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "out", "a.webm"), "video bytes");
  return dir;
}

const QA_AGENT = { label: "Tests & QA agent", agentId: "agent-qa" };

test("an agent attaches a file from its workspace: a copy, a row, and an event naming the agent", () => {
  const { dir, store, attachments, task } = setup();
  const ws = workspace();
  const view = attachments.attachFromWorkspace(task.id, ws, "./out/a.webm", { by: QA_AGENT });
  assert.equal(view.name, "a.webm");
  assert.equal(view.size, 11);
  assert.equal(view.mime, "video/webm");
  assert.equal(readFileSync(join(dir, "attachments", task.id, "a.webm"), "utf8"), "video bytes");
  assert.ok(existsSync(join(ws, "out", "a.webm")), "the workspace keeps its file");
  assert.deepEqual(store.attachments(task.id).map((a) => a.name), ["a.webm"]);
  const event = store.events(task.id)[0]!;
  assert.equal(event.summary, "Tests & QA agent attached a.webm");
  assert.deepEqual(event.link, { kind: "agent", id: "agent-qa", openable: true });
  assert.equal(store.getTask(task.id).description, "", "the definition isn't touched");
});

test("an absolute path inside the workspace works too", () => {
  const { attachments, task } = setup();
  const ws = workspace();
  assert.equal(attachments.attachFromWorkspace(task.id, ws, join(ws, "out", "a.webm"), { by: QA_AGENT }).name, "a.webm");
});

test("an attached file takes a free name, and `name` renames it on the way in", () => {
  const { attachments, task } = setup();
  const ws = workspace();
  assert.equal(attachments.attachFromWorkspace(task.id, ws, "out/a.webm", { by: QA_AGENT }).name, "a.webm");
  assert.equal(attachments.attachFromWorkspace(task.id, ws, "out/a.webm", { by: QA_AGENT }).name, "a (2).webm");
  assert.equal(attachments.attachFromWorkspace(task.id, ws, "out/a.webm", { name: "QA video, round 1.webm", by: QA_AGENT }).name, "QA video, round 1.webm");
});

test("files outside the workspace, directories, missing files and big files are refused, and nothing is written", () => {
  const { dir, store, attachments, task } = setup();
  const ws = workspace();
  const outside = mkdtempSync(join(tmpdir(), "wt-outside-"));
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(join(outside, "secret.txt"), join(ws, "link.txt"));
  writeFileSync(join(ws, "big.webm"), "");
  truncateSync(join(ws, "big.webm"), MAX_ATTACHMENT_BYTES + 1);
  const attach = (path: string) => () => attachments.attachFromWorkspace(task.id, ws, path, { by: QA_AGENT });
  assert.throws(attach(join(outside, "secret.txt")), /outside the task's workspace/);
  assert.throws(attach("../" + join(outside.split("/").at(-1)!, "secret.txt")), /outside the task's workspace/);
  assert.throws(attach("link.txt"), /outside the task's workspace/);
  assert.throws(attach("out"), /isn't a file/);
  assert.throws(attach("out/missing.webm"), /No file at out\/missing.webm/);
  assert.throws(attach("big.webm"), /at most 25 MB/);
  assert.deepEqual(store.attachments(task.id), []);
  assert.ok(!existsSync(join(dir, "attachments", task.id)) || readdirSync(join(dir, "attachments", task.id)).length === 0);
});

test("an agent's workspace is its task's worktree, or the project checkout on main-checkout tracks, and none before one exists", () => {
  const { store, task } = setup();
  assert.equal(store.agentWorkspace(task.id), null, "no workspace yet");
  store.bindWorkspace(task.id, "ws-1", "/worktrees/import");
  assert.equal(store.agentWorkspace(task.id), "/worktrees/import");
  const research = store.createTask({ title: "Which queue?", description: "", trackId: "research", projectPath: "/repo", projectName: "repo" });
  assert.equal(store.agentWorkspace(research.id), null);
  store.bindWorkspace(research.id, "ws-main", null, null, "main");
  assert.equal(store.agentWorkspace(research.id), "/repo");
  store.moveTask(research.id, "backlog", "you", "feature");
  assert.equal(store.agentWorkspace(research.id), "/repo", "a main-checkout task keeps the checkout on a worktree track");
});
