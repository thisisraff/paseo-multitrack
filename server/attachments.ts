import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { MAX_ATTACHMENT_BYTES, READ_CHUNK_BYTES } from "../shared/attachment-refs.ts";
import { fileKind } from "../shared/file-kind.ts";
import type { AttachedFile } from "../shared/tracks.ts";
import type { AttachmentOwner, AttachmentView } from "../shared/rpc.ts";
import type { Store } from "./store.ts";

const NAME_MAX = 200;
const STALE_MS = 24 * 60 * 60 * 1000;
const UPLOAD_IDLE_MS = 60 * 60 * 1000;
const DRAFT_ID = /^drf_[a-z0-9]{8,40}$/;

interface Upload {
  owner: AttachmentOwner;
  name: string;
  size: number;
  mime: string;
  received: number;
  next: number;
  part: string;
  touched: number;
}

type Opener = (path: string) => Promise<void>;

/**
 * A task's attached files: `<dir>/attachments/<taskId>/<name>`, stored under their real names so
 * agents see readable paths. Drafts (files attached in the New Task form) wait in
 * `<dir>/uploads/drafts/<draftId>/` with a manifest until the task is created. The store keeps the
 * rows and timeline events; this class keeps the files in step with them.
 *
 * Files are never modified in place: they're renamed or copied in under an unused name, renamed, or
 * deleted. Backups hard-link them as snapshots, which relies on that (decision 65).
 */
export class Attachments {
  private readonly root: string;
  private readonly store: Store;
  private readonly opener: Opener;
  private readonly now: () => number;
  private readonly uploads = new Map<string, Upload>();
  /** Drafts adopted or discarded since startup: a late upload must not bring their folder back. */
  private readonly endedDrafts = new Set<string>();

  constructor(dir: string, store: Store, opts: { opener?: Opener; now?: () => number } = {}) {
    this.root = dir;
    this.store = store;
    this.opener = opts.opener ?? openWithOs;
    this.now = opts.now ?? Date.now;
  }

  /** Absolute path of a task's attachments folder. */
  taskDir(taskId: string): string {
    return join(this.root, "attachments", safeSegment(taskId));
  }

  /** The task's files with absolute paths, for prompts. */
  files(taskId: string): AttachedFile[] {
    const dir = this.taskDir(taskId);
    return this.store.attachments(taskId).map((a) => ({ name: a.name, path: join(dir, a.name) }));
  }

  list(owner: AttachmentOwner): AttachmentView[] {
    return owner.kind === "task" ? this.store.attachments(owner.id) : this.readManifest(owner.id);
  }

  // --- uploads ---

  beginUpload(input: { owner: AttachmentOwner; name: string; size: number; mime: string }): string {
    if (input.size > MAX_ATTACHMENT_BYTES) throw new Error(`Files can be at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.`);
    this.requireOwner(input.owner);
    this.dropIdleUploads();
    const name = safeName(input.name);
    const uploadId = "upl_" + randomUUID().replaceAll("-", "");
    const dir = join(this.root, "uploads");
    mkdirSync(dir, { recursive: true });
    const part = join(dir, `${uploadId}.part`);
    writeFileSync(part, "");
    this.uploads.set(uploadId, { owner: input.owner, name, size: input.size, mime: input.mime, received: 0, next: 0, part, touched: this.now() });
    return uploadId;
  }

  appendChunk(uploadId: string, index: number, base64: string): number {
    const upload = this.upload(uploadId);
    if (index !== upload.next) throw new Error(`Expected chunk ${upload.next}, got ${index}.`);
    const bytes = Buffer.from(base64, "base64");
    if (upload.received + bytes.length > upload.size) {
      this.cancel(uploadId);
      throw new Error("The upload is bigger than announced.");
    }
    appendFileSync(upload.part, bytes);
    upload.received += bytes.length;
    upload.next++;
    upload.touched = this.now();
    return upload.received;
  }

  commit(uploadId: string): AttachmentView {
    const upload = this.upload(uploadId);
    if (upload.received !== upload.size) {
      this.cancel(uploadId);
      throw new Error(`The upload is incomplete (${upload.received} of ${upload.size} bytes).`);
    }
    this.uploads.delete(uploadId);
    const { owner } = upload;
    const dir = this.ownerDir(owner);
    mkdirSync(dir, { recursive: true });
    const name = this.uniqueName(owner, upload.name);
    const target = inside(dir, name);
    renameSync(upload.part, target);
    const mime = upload.mime || "application/octet-stream";
    if (owner.kind === "draft") {
      const view = { name, size: upload.size, mime, createdAt: new Date(this.now()).toISOString() };
      this.writeManifest(owner.id, [...this.readManifest(owner.id), view]);
      return view;
    }
    try {
      return this.store.addAttachment(owner.id, { name, size: upload.size, mime });
    } catch (err) {
      rmSync(target, { force: true });
      throw err;
    }
  }

  cancel(uploadId: string): void {
    const upload = this.uploads.get(uploadId);
    if (!upload) return;
    this.uploads.delete(uploadId);
    rmSync(upload.part, { force: true });
  }

  /** Abandoned uploads (no chunk for an hour) would otherwise linger until the next restart. */
  private dropIdleUploads(): void {
    const cutoff = this.now() - UPLOAD_IDLE_MS;
    for (const [id, upload] of this.uploads) if (upload.touched < cutoff) this.cancel(id);
  }

  /**
   * An agent attaches a file from its task's workspace (attach_file). The file is copied, so it
   * outlives the worktree. Only regular files inside the workspace, symlinks resolved, are taken.
   */
  attachFromWorkspace(taskId: string, workspaceDir: string, path: string, options: { name?: string; by: { label: string; agentId: string } }): AttachmentView {
    const root = realpathSync(workspaceDir);
    let source: string;
    try {
      source = realpathSync(resolve(root, path));
    } catch {
      throw new Error(`No file at ${path}.`);
    }
    if (source !== root && !source.startsWith(root + sep)) throw new Error(`${path} is outside the task's workspace (${root}). Only files inside it can be attached.`);
    const stat = statSync(source);
    if (!stat.isFile()) throw new Error(`${path} isn't a file.`);
    if (stat.size > MAX_ATTACHMENT_BYTES) throw new Error(`Files can be at most ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB; ${path} is ${(stat.size / (1024 * 1024)).toFixed(1)} MB.`);
    const owner: AttachmentOwner = { kind: "task", id: taskId };
    const dir = this.ownerDir(owner);
    mkdirSync(dir, { recursive: true });
    const name = this.uniqueName(owner, safeName(options.name?.trim() || basename(source)));
    const target = inside(dir, name);
    copyFileSync(source, target);
    try {
      return this.store.addAttachment(taskId, { name, size: stat.size, mime: fileKind(name).mime }, options.by);
    } catch (err) {
      rmSync(target, { force: true });
      throw err;
    }
  }

  // --- reading and managing ---

  /** `length` bytes from `offset`, as base64, plus the file's size. */
  read(owner: AttachmentOwner, name: string, offset: number, length: number): { data: string; size: number } {
    const path = this.existingPath(owner, name);
    const size = statSync(path).size;
    const want = Math.max(0, Math.min(length, READ_CHUNK_BYTES, size - offset));
    const buffer = Buffer.alloc(want);
    const fd = openSync(path, "r");
    try {
      const read = want > 0 ? readSync(fd, buffer, 0, want, offset) : 0;
      return { data: buffer.subarray(0, read).toString("base64"), size };
    } finally {
      closeSync(fd);
    }
  }

  /** Returns the name the file ended up with (suffixed when the new name was taken). */
  rename(owner: AttachmentOwner, from: string, to: string): string {
    const source = this.existingPath(owner, from);
    const wanted = safeName(to);
    if (wanted === from) return from;
    const name = this.uniqueName(owner, wanted);
    const dir = this.ownerDir(owner);
    const target = inside(dir, name);
    renameSync(source, target);
    try {
      if (owner.kind === "task") this.store.renameAttachment(owner.id, from, name);
      else this.writeManifest(owner.id, this.readManifest(owner.id).map((a) => (a.name === from ? { ...a, name } : a)));
    } catch (err) {
      renameSync(target, source);
      throw err;
    }
    return name;
  }

  remove(owner: AttachmentOwner, name: string): void {
    if (owner.kind === "task") this.store.removeAttachment(owner.id, name);
    else {
      const files = this.readManifest(owner.id);
      if (!files.some((a) => a.name === name)) throw new Error(`No attachment named ${name}`);
      this.writeManifest(owner.id, files.filter((a) => a.name !== name));
    }
    rmSync(inside(this.ownerDir(owner), name), { force: true });
  }

  async open(owner: AttachmentOwner, name: string): Promise<void> {
    await this.opener(this.existingPath(owner, name));
  }

  /** Moves a draft's files to a just-created task. Files that fail to move are skipped and reported. */
  adoptDraft(draftId: string, taskId: string): string[] {
    const files = this.readManifest(draftId);
    const skipped: string[] = [];
    if (files.length > 0) {
      const from = this.draftDir(draftId);
      const owner: AttachmentOwner = { kind: "task", id: taskId };
      const dir = this.taskDir(taskId);
      mkdirSync(dir, { recursive: true });
      for (const file of files) {
        try {
          const name = this.uniqueName(owner, file.name);
          renameSync(inside(from, file.name), inside(dir, name));
          this.store.addAttachment(taskId, { name, size: file.size, mime: file.mime });
        } catch {
          skipped.push(file.name);
        }
      }
    }
    this.discardDraft(draftId);
    return skipped;
  }

  /** Ends the draft: uploads still running to it are dropped, and it takes no new ones. */
  discardDraft(draftId: string): void {
    const dir = this.draftDir(draftId);
    this.endedDrafts.add(draftId);
    for (const [id, upload] of this.uploads) if (upload.owner.kind === "draft" && upload.owner.id === draftId) this.cancel(id);
    rmSync(dir, { recursive: true, force: true });
  }

  deleteTaskFiles(taskId: string): void {
    rmSync(this.taskDir(taskId), { recursive: true, force: true });
  }

  /**
   * Startup cleanup: half-finished uploads (they only live in memory), drafts nobody came back to
   * within a day, and folders of tasks that no longer exist, once `backUp` has backed them up.
   * Throws, keeping those folders, when it couldn't.
   */
  sweep(backUp: () => boolean): void {
    const uploads = join(this.root, "uploads");
    for (const entry of listDir(uploads)) {
      if (entry.endsWith(".part")) rmSync(join(uploads, entry), { force: true });
    }
    const drafts = join(uploads, "drafts");
    for (const entry of listDir(drafts)) {
      const path = join(drafts, entry);
      if (this.now() - statSync(path).mtimeMs > STALE_MS) rmSync(path, { recursive: true, force: true });
    }
    const tasks = join(this.root, "attachments");
    const orphans = listDir(tasks).filter((entry) => !this.store.hasTask(entry));
    if (!orphans.length) return;
    // A database that lost tasks would otherwise take their files with it (decision 65).
    if (!backUp()) throw new Error(`kept ${orphans.length} folders of tasks the database doesn't know: the backup before deleting them failed`);
    for (const entry of orphans) rmSync(join(tasks, entry), { recursive: true, force: true });
  }

  // --- helpers ---

  private upload(uploadId: string): Upload {
    const upload = this.uploads.get(uploadId);
    if (!upload) throw new Error("Unknown or expired upload. Try attaching the file again.");
    return upload;
  }

  private requireOwner(owner: AttachmentOwner): void {
    if (owner.kind === "task") {
      if (!this.store.hasTask(owner.id)) throw new Error(`Task not found: ${owner.id}`);
    } else if (!DRAFT_ID.test(owner.id)) {
      throw new Error("Invalid draft id.");
    } else if (this.endedDrafts.has(owner.id)) {
      throw new Error("That draft no longer exists: the task was created or cancelled.");
    }
  }

  private ownerDir(owner: AttachmentOwner): string {
    this.requireOwner(owner);
    return owner.kind === "task" ? this.taskDir(owner.id) : this.draftDir(owner.id);
  }

  private draftDir(draftId: string): string {
    if (!DRAFT_ID.test(draftId)) throw new Error("Invalid draft id.");
    return join(this.root, "uploads", "drafts", draftId);
  }

  private existingPath(owner: AttachmentOwner, name: string): string {
    const known = this.list(owner).some((a) => a.name === name);
    const path = inside(this.ownerDir(owner), name);
    if (!known || !existsSync(path)) throw new Error(`No attachment named ${name}`);
    return path;
  }

  /** `name`, or `name (2).ext`, `name (3).ext`… whichever is free. */
  private uniqueName(owner: AttachmentOwner, name: string): string {
    const taken = new Set(this.list(owner).map((a) => a.name));
    const dir = this.ownerDir(owner);
    const free = (candidate: string) => !taken.has(candidate) && !existsSync(join(dir, candidate));
    if (free(name)) return name;
    const dot = name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let n = 2; ; n++) {
      const candidate = `${stem} (${n})${ext}`;
      if (free(candidate)) return candidate;
    }
  }

  private readManifest(draftId: string): AttachmentView[] {
    try {
      return JSON.parse(readFileSync(join(this.draftDir(draftId), "manifest.json"), "utf8")) as AttachmentView[];
    } catch {
      return [];
    }
  }

  private writeManifest(draftId: string, files: AttachmentView[]): void {
    const dir = this.draftDir(draftId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(files));
  }
}

/**
 * A file name safe to store: the last path segment, without control characters, at most 200
 * characters (keeping the extension). Throws for names that are empty or `.`/`..`.
 */
export function safeName(raw: string): string {
  let name = basename(raw.replaceAll("\\", "/").replace(/\/+$/, ""))
    .replace(/[\u0000-\u001f\u007f/\\]/g, "")
    .trim();
  if (name === "manifest.json") name = "manifest (file).json";
  if (name.length > NAME_MAX) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : "";
    name = name.slice(0, NAME_MAX - ext.length).trimEnd() + ext;
  }
  if (!name || name === "." || name === "..") throw new Error("That file name can't be used.");
  return name;
}

/** Task ids become folder names: keep them to one plain segment. */
function safeSegment(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid id: ${id}`);
  return id;
}

/** `dir/name`, refusing anything that would resolve outside `dir`. */
function inside(dir: string, name: string): string {
  const path = resolve(dir, name);
  if (!path.startsWith(resolve(dir) + sep)) throw new Error("That file name can't be used.");
  return path;
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Opens a file with the OS default app. No shell on any platform: the path is passed as one
 * argument. On Windows this goes through explorer.exe rather than `cmd /c start`, so cmd never
 * parses the path (names may contain `&`, `|`, ...). explorer.exe exits non-zero even on success,
 * so there only a failure to launch it counts as an error.
 */
export function openWithOs(path: string): Promise<void> {
  const win = process.platform === "win32";
  const [command, args] = process.platform === "darwin" ? ["open", [path]] : win ? ["explorer.exe", [path]] : ["xdg-open", [path]];
  return new Promise((done, fail) => {
    execFile(command, args as string[], { windowsHide: true }, (err) => {
      if (!err || (win && typeof err.code === "number")) return done();
      fail(new Error(`Couldn't open ${basename(path)}: ${err.message}`));
    });
  });
}
