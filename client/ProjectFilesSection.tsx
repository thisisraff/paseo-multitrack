import type { PluginTheme } from "@getpaseo/plugin";
import { SettingsSection } from "@getpaseo/plugin/client/ui";
import { useContext, useEffect, useState } from "react";
import { Text, View } from "react-native";
import { PROJECT_FILE, SAMPLE_PROJECT_FILE, type ProjectFile } from "../shared/project-file.ts";
import type { z } from "zod";
import type { projectFilesListRpc } from "../shared/rpc.ts";
import { copyToClipboard } from "./copy.ts";
import { useProjectFiles } from "./hooks.ts";
import { MONO } from "./markdown/Markdown.tsx";
import { Compact, DisclosureRow, LinkButton, SPACE, Tag, TYPE } from "./ui.tsx";

type ProjectFileState = z.output<typeof projectFilesListRpc.output>["projects"][number]["file"];
type Chip = { label: string; tone: "success" | "warning" | "danger" };

/** One collapsible row per Paseo project: what its project file says, or why there's nothing to show. It only shows the file. */
export function ProjectFilesSection({ theme }: { theme: PluginTheme }) {
  const files = useProjectFiles();
  const muted = { color: theme.colors.foregroundMuted, fontSize: TYPE.meta };
  return (
    <SettingsSection title="Projects">
      <Text style={muted}>Commands and prompts come from each repo's project file, {PROJECT_FILE}. Read-only here: edit and commit the file.</Text>
      {files.isPending ? <Text style={muted}>Loading…</Text> : null}
      {files.error ? <Text style={{ color: theme.colors.statusDanger, fontSize: TYPE.meta }}>Couldn't read the project files: {files.error.message}</Text> : null}
      {files.data?.projects.length === 0 ? <Text style={muted}>No projects in Paseo yet.</Text> : null}
      <View>
        {files.data?.projects.map((p) => (
          <DisclosureRow
            key={p.path}
            theme={theme}
            title={p.name}
            // A screen reader hears the chips too: shut, they're all the row says about the file.
            label={[p.name, p.path, ...chipsFor(p.file).map((c) => c.label)].join(", ")}
            // Problems start open; a missing file stays shut, since Copy sample already sits in the row.
            initiallyOpen={p.file.state === "error" || (p.file.state === "ok" && p.file.file.warnings.length > 0)}
            detail={
              <View style={{ gap: SPACE.xs }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: TYPE.small, fontFamily: MONO }}>{p.path}</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: SPACE.xs }}>
                  {chipsFor(p.file).map((c) => (
                    <Tag key={c.label} theme={theme} label={c.label} tone={c.tone} />
                  ))}
                </View>
              </View>
            }
            right={p.file.state === "missing" ? <CopySample theme={theme} /> : null}
          >
            {p.file.state === "ok" ? <FileValues file={p.file.file} theme={theme} /> : null}
            {p.file.state === "missing" ? <Code theme={theme} text={SAMPLE_PROJECT_FILE} /> : null}
            {p.file.state === "error" ? <Text style={{ color: theme.colors.statusDanger, fontSize: TYPE.meta }}>{p.file.error}</Text> : null}
          </DisclosureRow>
        ))}
      </View>
    </SettingsSection>
  );
}

function chipsFor(file: ProjectFileState): Chip[] {
  if (file.state === "missing") return [{ label: "no project file", tone: "warning" }];
  if (file.state === "error") return [{ label: "can't read file", tone: "danger" }];
  const { commands, prompts } = file.file;
  return [
    commands.qa ? { label: "qa", tone: "success" } : { label: "no qa", tone: "warning" },
    commands.deploy || prompts.deploy ? { label: "deploy", tone: "success" } : { label: "no deploy", tone: "warning" },
  ];
}

function CopySample({ theme }: { theme: PluginTheme }) {
  const [copied, setCopied] = useState<"Copied" | "Couldn't copy" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <LinkButton
      theme={theme}
      label={copied ?? "Copy sample"}
      // The label alone says what happened once pressed.
      hint={copied ? undefined : `Copy a sample ${PROJECT_FILE}`}
      onPress={() => copyToClipboard(SAMPLE_PROJECT_FILE).then(() => setCopied("Copied"), () => setCopied("Couldn't copy"))}
    />
  );
}

/** A selectable, wrapping code block. */
function Code({ theme, text }: { theme: PluginTheme; text: string }) {
  const { colors } = theme;
  return (
    <Text
      selectable
      style={{ color: colors.foreground, fontSize: TYPE.meta, fontFamily: MONO, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border, borderRadius: 6, padding: SPACE.sm }}
    >
      {text}
    </Text>
  );
}

/** Each command and prompt as key and value; the key beside its value on wide layouts, above it on compact ones. */
function FileValues({ file: { commands, prompts, warnings }, theme }: { file: ProjectFile; theme: PluginTheme }) {
  const compact = useContext(Compact);
  const muted = theme.colors.foregroundMuted;
  const entries = [
    ...Object.entries(commands).map(([name, cmd]) => ({ key: `commands.${name}`, value: cmd.command, note: [cmd.url, cmd.notes?.trim()].filter(Boolean).join(" · ") })),
    ...Object.entries(prompts).map(([name, text]) => ({ key: `prompts.${name}`, value: text, note: "" })),
  ];
  return (
    <>
      {entries.map((e) => (
        <View key={e.key} style={{ flexDirection: compact ? "column" : "row", gap: compact ? SPACE.xs : SPACE.md }}>
          <Text style={{ color: muted, fontSize: TYPE.meta, fontFamily: MONO, width: compact ? undefined : 140, paddingTop: compact ? 0 : SPACE.sm }}>{e.key}</Text>
          <View style={{ flex: compact ? undefined : 1, minWidth: 0, gap: SPACE.xs }}>
            <Code theme={theme} text={e.value} />
            {e.note ? <Text style={{ color: muted, fontSize: TYPE.small }}>{e.note}</Text> : null}
          </View>
        </View>
      ))}
      {warnings.map((w) => (
        <Text key={w} style={{ color: theme.colors.statusWarning, fontSize: TYPE.meta }}>
          {w}
        </Text>
      ))}
    </>
  );
}
