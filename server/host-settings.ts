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
    return this.load().values;
  }

  /** `leads` is typed by hand, so a mistake there costs no other setting; `badLeads` is what was typed, for `save` to keep. */
  private load(): { values: HostSettingsValues; badLeads?: unknown } {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8"));
      const leads = hostSettingsSchema.shape.leads.safeParse(raw?.leads);
      if (leads.success) return { values: hostSettingsSchema.parse(raw) };
      const values = hostSettingsSchema.parse({ ...raw, leads: {} });
      this.log(`leads in ${this.file} can't be read (${errorMessage(leads.error)}); ignoring all leads until it's fixed.`);
      return { values, badLeads: raw.leads };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log(`${this.file} can't be read (${errorMessage(err)}); using the default settings.`);
      return { values: hostSettingsSchema.parse({}) };
    }
  }

  /** Replaces the given sections whole. Through a rename, so a crash can't leave half a file. */
  save(patch: Partial<HostSettingsValues>): HostSettingsValues {
    const { values, badLeads } = this.load();
    const next = hostSettingsSchema.parse({ ...values, ...patch });
    const written = badLeads === undefined || patch.leads ? next : { ...next, leads: badLeads };
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(written, null, 2)}\n`);
    renameSync(temp, this.file);
    return next;
  }
}
