import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import type { TrackerStatus } from "../shared/rpc.ts";
import { copyToClipboard } from "./copy.ts";
import { MONO } from "./markdown/Markdown.tsx";
import { DisclosureRow, IconButton, SPACE, TYPE, WEIGHT } from "./ui.tsx";

const HEADINGS: Record<TrackerStatus["kind"], string> = {
  ok: "Multitrack is running",
  missing: "Multitrack's database is missing",
  broken: "Multitrack's database can't be opened",
  tracks: "The tracks can't be loaded",
  ahead: "A newer version of the plugin upgraded the database",
  older: "Multitrack's database is in an older format",
};

const COPIED_MS = 1500;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Today, 2:01 AM", "Yesterday, 11:30 PM", "Oct 21, 2:01 AM", in local time. */
export function backupTime(iso: string, now = new Date()): string {
  const at = new Date(iso);
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  const date = days === 0 ? "Today" : days === 1 ? "Yesterday" : `${MONTHS[at.getMonth()]} ${at.getDate()}`;
  const hour = at.getHours() % 12 || 12;
  return `${date}, ${hour}:${String(at.getMinutes()).padStart(2, "0")} ${at.getHours() < 12 ? "AM" : "PM"}`;
}

/** A POSIX shell argument: as is when it's safe, otherwise single-quoted, so a path with spaces stays one argument. */
export function shellArg(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * Shown in place of the board when the tracker didn't open (decision 65): what's wrong in plain
 * words, the newest backup and the command that restores it, with the technical error folded away.
 */
export function TrackerUnavailable({ theme, status }: { theme: PluginTheme; status: TrackerStatus }) {
  const { colors } = theme;
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const backup = status.newestBackup;
  const restore = `node ${status.restoreScript ? shellArg(status.restoreScript) : "<plugin folder>/scripts/restore-tracker.mjs"}`;
  const command = backup ? `${restore} ${backup.name}` : restore;
  // The tracks, ahead and older cases leave the database alone: starting fresh would lose tasks for nothing.
  const dataAtStake = status.kind !== "tracks" && status.kind !== "ahead" && status.kind !== "older";
  const ahead = status.kind === "ahead";
  const muted = { color: colors.foregroundMuted, fontSize: TYPE.meta };
  const mono = { color: colors.foregroundMuted, fontSize: TYPE.meta, fontFamily: MONO };
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: SPACE.xxl, alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: 640, gap: SPACE.md, padding: SPACE.xl, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: TYPE.title, fontWeight: WEIGHT.semibold }}>
          {HEADINGS[status.kind]}
        </Text>
        {dataAtStake ? (
          <Text style={{ color: colors.foreground, fontSize: TYPE.body, lineHeight: 20 }}>
            Nothing was deleted: the attachments, tracks and backups are still there, so Multitrack didn't start empty over them.
          </Text>
        ) : null}
        {ahead ? (
          <Text style={{ color: colors.foreground, fontSize: TYPE.body, lineHeight: 20 }}>
            Nothing was written to it. Update the plugin again, or restore the pre-migration backup taken just before that upgrade, which loses what changed since.
          </Text>
        ) : null}
        {status.kind === "older" ? (
          <Text style={{ color: colors.foreground, fontSize: TYPE.body, lineHeight: 20 }}>
            Nothing was written to it. This version of the plugin can't open it. A version-30 database opens with the plugin at commit b4e7e48 or earlier, which moves it onto the current format; then update the plugin again. Or restore the newest backup, which loses what changed since.
          </Text>
        ) : null}

        <View style={{ gap: SPACE.sm }}>
          <Text style={{ color: colors.foreground, fontSize: TYPE.row, fontWeight: WEIGHT.semibold }}>
            {backup ? (ahead ? "Restore the pre-migration backup" : "Restore the newest backup") : ahead ? "No pre-migration backup" : "No backup yet"}
          </Text>
          {backup ? <Text style={{ color: colors.foreground, fontSize: TYPE.row }}>{`${backupTime(backup.time)} · ${backup.kind} · ${backup.tasks} tasks`}</Text> : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: SPACE.sm, paddingVertical: SPACE.sm, paddingHorizontal: SPACE.md, borderRadius: 6, backgroundColor: colors.surface2 }}>
            <Text selectable style={{ flex: 1, color: colors.foreground, fontSize: TYPE.meta, fontFamily: MONO }}>
              {command}
            </Text>
            <IconButton
              theme={theme}
              icon="Copy"
              hint={backup ? "Copy the restore command" : "Copy the command that lists backups"}
              onPress={() => copyToClipboard(command).then(() => setCopied("copied"), () => setCopied("failed"))}
            />
          </View>
          <Text style={muted}>
            {copied === "copied" ? "Copied." : copied === "failed" ? "Couldn't copy: select the command instead." : `Run it in a terminal with Node 22.18 or later${status.restoreScript ? "" : " (paseo plugin ls multitrack --json shows the plugin folder)"}. It lists the backups when run without a name.`}
          </Text>
        </View>

        <View style={{ gap: SPACE.xs }}>
          <Text selectable style={mono}>{status.dbPath}</Text>
          <Text selectable style={mono}>{status.backupsDir}</Text>
        </View>
        {dataAtStake ? <Text style={muted}>{`To start fresh on purpose, move ${status.dataDir} aside.`}</Text> : null}

        {status.detail ? (
          <DisclosureRow theme={theme} title="Details">
            <Text selectable style={mono}>{status.detail}</Text>
          </DisclosureRow>
        ) : null}
      </View>
    </ScrollView>
  );
}
