import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { errorMessage } from "../shared/errors.ts";
import { hostSettingsSchema, type HostSettingsValues } from "../shared/settings.ts";

/**
 * The session defaults and Merge PR's choice, in one JSON file in the tracker's data dir (decision 69):
 * nothing the plugin host does on a repoint touches it, it needs no database, and backups copy it.
 */
export class HostSettings {
  private readonly file: string;
  private readonly log: (msg: string) => void;

  constructor(file: string, log: (msg: string) => void) {
    this.file = file;
    this.log = log;
  }

  /** The saved values. A missing or unreadable file means the defaults, and an unreadable one is logged. */
  read(): HostSettingsValues {
    try {
      return hostSettingsSchema.parse(JSON.parse(readFileSync(this.file, "utf8")));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log(`${this.file} can't be read (${errorMessage(err)}); using the default settings.`);
      return hostSettingsSchema.parse({});
    }
  }

  /** Replaces the given sections whole. Through a rename, so a crash can't leave half a file. */
  save(patch: Partial<HostSettingsValues>): HostSettingsValues {
    const next = hostSettingsSchema.parse({ ...this.read(), ...patch });
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(temp, this.file);
    return next;
  }
}
