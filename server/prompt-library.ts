import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { COMMAND_NAME } from "../shared/prompt-placeholders.ts";
import shipped from "./shipped.json" with { type: "json" };

export type LibrarySource = "shipped" | "yours";
export interface LibraryPrompt {
  text: string;
  source: LibrarySource;
  /** The file it was read from; for a shipped prompt, its file in the package (`server/library/<name>.md`). */
  path: string;
}

/**
 * The shipped library's files by name, as committed in shipped.json: Paseo's host bundles the server
 * and evaluates it with eval, so the plugin can't find its own folder to read `server/library/` at run
 * time (scripts/embed-shipped.ts).
 */
export const SHIPPED_LIBRARY_FILES: Readonly<Record<string, string>> = shipped.library;

/**
 * The library prompts (CONTEXT.md): the shipped library's prompts, then yours over them. Your flat
 * folder is re-read when its contents change, so a file dropped into your library applies to
 * the next start without a restart. In yours, a file whose name isn't `<prompt name>.md` is ignored and
 * listed as an error; README.md is left alone, and subfolders are ignored.
 */
export class PromptLibrary {
  private readonly shipped: Readonly<Record<string, string>>;
  private readonly yourDir: string | null;
  private signature: string | null = null;
  private loaded: Record<string, LibraryPrompt> = {};
  private fileErrors: { file: string; error: string }[] = [];

  /** `yourDir` null: the shipped library alone. */
  constructor(shipped: Readonly<Record<string, string>>, yourDir: string | null) {
    this.shipped = shipped;
    this.yourDir = yourDir;
  }

  prompts(): Record<string, LibraryPrompt> {
    this.refresh();
    return this.loaded;
  }

  /** Your library's files that aren't prompts. */
  errors(): { file: string; error: string }[] {
    this.refresh();
    return this.fileErrors;
  }

  /** Just the texts, as `{prompts.<name>}` reads them. */
  texts(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.prompts()).map(([name, p]) => [name, p.text]));
  }

  private refresh(): void {
    const yours = this.yourDir === null ? [] : files(this.yourDir);
    const signature = yours.map((f) => `${f.name}:${f.mtime}`).join("|");
    if (signature === this.signature) return;
    this.signature = signature;
    const loaded: Record<string, LibraryPrompt> = {};
    const errors: { file: string; error: string }[] = [];
    for (const [name, text] of Object.entries(this.shipped)) {
      loaded[name] = { text: trimEnd(text), source: "shipped", path: `server/library/${name}.md` };
    }
    for (const { name: file } of yours) {
      const name = file.endsWith(".md") ? file.slice(0, -3) : null;
      if (name === null || !COMMAND_NAME.test(name)) {
        if (file !== "README.md") errors.push({ file, error: `ignored: a library prompt is <name>.md, its name lowercase letters, digits and dashes` });
        continue;
      }
      const path = join(this.yourDir!, file);
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        continue;
      }
      loaded[name] = { text: trimEnd(text), source: "yours", path };
    }
    this.loaded = Object.fromEntries(Object.entries(loaded).sort(([a], [b]) => a.localeCompare(b)));
    this.fileErrors = errors;
  }
}

function trimEnd(text: string): string {
  return text.replace(/(\r?\n)+$/, "");
}

/** The folder's files (not subfolders) with their mtimes, in name order; none when it doesn't exist. */
function files(dir: string): { name: string; mtime: number }[] {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const stat = statSync(join(dir, name));
      return stat.isFile() ? [{ name, mtime: stat.mtimeMs }] : [];
    } catch {
      return [];
    }
  });
}

/** The shipped library alone, for whatever runs without your library (tests, the template checks). */
export const SHIPPED_LIBRARY = new PromptLibrary(SHIPPED_LIBRARY_FILES, null);
