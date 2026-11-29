import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { errorMessage } from "../shared/errors.ts";

export interface YamlFileError {
  file: string;
  error: string;
}

export interface YamlDirOptions<T> {
  /** Written next to the files, and rewritten when it differs, so existing users see new options. */
  readme: string;
  /** Validates one parsed file. Throws with a readable message. */
  parse(raw: unknown): T;
  /** What two files mustn't share (a track id). */
  key(item: T): string;
  /** The error for the second file that claims `key`. */
  duplicate(key: string, otherFile: string): string;
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * A directory of YAML files the user edits by hand. Files are re-read whenever the directory's
 * contents change, so an edit never needs a plugin reload. A file that fails to load is reported
 * with its error and otherwise ignored.
 */
export class YamlDir<T> {
  private readonly dir: string;
  private readonly options: YamlDirOptions<T>;
  private signature: string | null = null;
  private loaded: readonly T[] = [];
  private fileErrors: YamlFileError[] = [];

  constructor(dir: string, options: YamlDirOptions<T>) {
    this.dir = dir;
    this.options = options;
    mkdirSync(dir, { recursive: true });
    const readme = join(dir, "README.md");
    if (readText(readme) !== options.readme) writeFileSync(readme, options.readme);
  }

  /** The files that loaded, in file name order. */
  items(): readonly T[] {
    this.refresh();
    return this.loaded;
  }

  errors(): YamlFileError[] {
    this.refresh();
    return this.fileErrors;
  }

  private refresh(): void {
    const files = readdirSync(this.dir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort();
    const signature = files.map((f) => `${f}:${statSync(join(this.dir, f)).mtimeMs}`).join("|");
    if (signature === this.signature) return;
    this.signature = signature;

    const items: T[] = [];
    const errors: YamlFileError[] = [];
    const seen = new Map<string, string>();
    for (const file of files) {
      try {
        const item = this.options.parse(parse(readFileSync(join(this.dir, file), "utf8")));
        const key = this.options.key(item);
        const other = seen.get(key);
        if (other) throw new Error(this.options.duplicate(key, other));
        seen.set(key, file);
        items.push(item);
      } catch (err) {
        errors.push({ file, error: errorMessage(err) });
      }
    }
    this.loaded = items;
    this.fileErrors = errors;
  }
}
