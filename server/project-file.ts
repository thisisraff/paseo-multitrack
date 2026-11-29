import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { errorMessage } from "../shared/errors.ts";
import { parseProjectFile, PROJECT_FILE, type ProjectFile } from "../shared/project-file.ts";

export type ProjectFileState = { state: "missing" } | { state: "ok"; file: ProjectFile } | { state: "error"; error: string };

/** The project file in a checkout. Read on every call: a cached copy could go stale after an edit or a pull. */
export function readProjectFile(dir: string): ProjectFileState {
  try {
    return { state: "ok", file: parseProjectFile(parse(readFileSync(join(dir, PROJECT_FILE), "utf8"))) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "missing" };
    return { state: "error", error: errorMessage(err) };
  }
}
