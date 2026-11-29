// The source editor's operations: each takes the text and selection and returns new ones.

export interface Selection {
  start: number;
  end: number;
}

export interface Edit {
  text: string;
  selection: Selection;
}

const INDENT = "  ";

/** Replaces the selection with `snippet` and puts the cursor after it. */
export function insertAt(text: string, sel: Selection, snippet: string): Edit {
  const at = sel.start + snippet.length;
  return { text: text.slice(0, sel.start) + snippet + text.slice(sel.end), selection: { start: at, end: at } };
}

/**
 * Wraps the selection in `marker` (`**`, `*`, `` ` ``), or unwraps it when it's already wrapped.
 * With nothing selected the cursor lands between the markers.
 */
export function wrap(text: string, sel: Selection, marker: string): Edit {
  const before = text.slice(0, sel.start);
  const inner = text.slice(sel.start, sel.end);
  const after = text.slice(sel.end);
  const m = marker.length;
  if (before.endsWith(marker) && after.startsWith(marker) && !(marker === "*" && before.endsWith("**") && after.startsWith("**") && inner.length > 0)) {
    return { text: before.slice(0, -m) + inner + after.slice(m), selection: { start: sel.start - m, end: sel.end - m } };
  }
  if (inner.length > 2 * m && inner.startsWith(marker) && inner.endsWith(marker)) {
    const unwrapped = inner.slice(m, -m);
    return { text: before + unwrapped + after, selection: { start: sel.start, end: sel.start + unwrapped.length } };
  }
  return { text: before + marker + inner + marker + after, selection: { start: sel.start + m, end: sel.end + m } };
}

/** Inline code for a selection on one line; a fenced block when it spans lines. */
export function code(text: string, sel: Selection): Edit {
  const inner = text.slice(sel.start, sel.end);
  if (!inner.includes("\n")) return wrap(text, sel, "`");
  const before = text.slice(0, sel.start);
  const lead = before.length === 0 || before.endsWith("\n") ? "" : "\n";
  const block = `${lead}\`\`\`\n${inner.replace(/\n$/, "")}\n\`\`\`\n`;
  const start = sel.start + lead.length + 4;
  return { text: before + block + text.slice(sel.end).replace(/^\n/, ""), selection: { start, end: start + inner.replace(/\n$/, "").length } };
}

/** Where the line holding `at` starts. lastIndexOf clamps a negative index to 0, so offset 0 needs its own case. */
function lineStart(text: string, at: number): number {
  return at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
}

/** The [start, end) range of the whole lines the selection touches. */
function lineRange(text: string, sel: Selection): { from: number; to: number } {
  const from = lineStart(text, sel.start);
  const endAt = sel.end > sel.start && text[sel.end - 1] === "\n" ? sel.end - 1 : sel.end;
  const nl = text.indexOf("\n", endAt);
  return { from, to: nl === -1 ? text.length : nl };
}

const LIST_PREFIX = /^(\s*)(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)/;

/**
 * Toggles a line prefix (`# `, `- `, `- [ ] `) on every selected line. When every line already has
 * it, it's removed; otherwise lines get it, replacing any other list or heading prefix.
 */
export function toggleLinePrefix(text: string, sel: Selection, prefix: string): Edit {
  const { from, to } = lineRange(text, sel);
  const lines = text.slice(from, to).split("\n");
  const has = (line: string) => {
    const m = LIST_PREFIX.exec(line);
    if (!m) return false;
    const rest = line.slice(m[1]!.length);
    const checkbox = /^[-*+]\s+\[[ xX]\]\s/.test(rest);
    if (prefix === "- [ ] ") return checkbox;
    if (prefix === "- ") return /^[-*+]\s/.test(rest) && !checkbox;
    return rest.startsWith(prefix);
  };
  // Blank lines don't vote, but with no other lines there's nothing to remove the prefix from.
  const filled = lines.filter((l) => l.trim());
  const all = filled.length > 0 && filled.every(has);
  const next = lines.map((line) => {
    if (!line.trim() && lines.length > 1) return line;
    const m = LIST_PREFIX.exec(line);
    const indent = m ? m[1]! : (/^\s*/.exec(line)?.[0] ?? "");
    const body = m ? line.slice(m[0].length) : line.slice(indent.length);
    return all ? indent + body : indent + prefix + body;
  });
  const replaced = next.join("\n");
  const delta = replaced.length - (to - from);
  const single = lines.length === 1;
  return {
    text: text.slice(0, from) + replaced + text.slice(to),
    selection: single
      ? { start: Math.max(from, sel.start + delta), end: Math.max(from, sel.end + delta) }
      : { start: from, end: from + replaced.length },
  };
}

/** `[text](url)` with the URL selected, ready to be typed over. */
export function insertLink(text: string, sel: Selection): Edit {
  const label = text.slice(sel.start, sel.end) || "link";
  const url = "https://";
  const snippet = `[${label}](${url})`;
  const start = sel.start + label.length + 3;
  return { text: text.slice(0, sel.start) + snippet + text.slice(sel.end), selection: { start, end: start + url.length } };
}

const ITEM = /^(\s*)(?:([-*+])\s+(\[[ xX]\]\s+)?|(\d+)([.)])\s+)/;

/**
 * Enter inside a list item: the next line starts the next item (numbers count up, checkboxes
 * start unticked). Enter on an empty item ends the list. Null when Enter isn't in a list.
 */
export function continueListOnEnter(text: string, sel: Selection): Edit | null {
  if (sel.start !== sel.end) return null;
  const from = lineStart(text, sel.start);
  const line = text.slice(from, sel.start);
  const m = ITEM.exec(line);
  if (!m) return null;
  const [prefix, indent, bullet, box, num, delim] = m;
  if (line.length === prefix.length && text.slice(sel.start).split("\n")[0]!.trim() === "") {
    // An empty item: end the list by removing its marker.
    const lineEnd = text.indexOf("\n", sel.start);
    const to = lineEnd === -1 ? text.length : lineEnd;
    return { text: text.slice(0, from) + text.slice(to), selection: { start: from, end: from } };
  }
  const next = bullet ? `${indent}${bullet} ${box ? "[ ] " : ""}` : `${indent}${Number(num) + 1}${delim} `;
  return insertAt(text, sel, "\n" + next);
}

/** Tab: indents every selected line (or inserts an indent at the cursor in the middle of a line). */
export function indent(text: string, sel: Selection): Edit {
  const { from, to } = lineRange(text, sel);
  const lines = text.slice(from, to).split("\n");
  const inList = lines.length === 1 && ITEM.test(lines[0]!);
  if (sel.start === sel.end && lines.length === 1 && !inList) return insertAt(text, sel, INDENT);
  const replaced = lines.map((l) => INDENT + l).join("\n");
  return {
    text: text.slice(0, from) + replaced + text.slice(to),
    selection: lines.length === 1 ? { start: sel.start + INDENT.length, end: sel.end + INDENT.length } : { start: from, end: from + replaced.length },
  };
}

/** Shift+Tab: removes up to one indent from every selected line. */
export function outdent(text: string, sel: Selection): Edit {
  const { from, to } = lineRange(text, sel);
  const lines = text.slice(from, to).split("\n");
  const removed: number[] = [];
  const replaced = lines
    .map((l) => {
      const n = l.startsWith("\t") ? 1 : Math.min(INDENT.length, /^ */.exec(l)![0].length);
      removed.push(n);
      return l.slice(n);
    })
    .join("\n");
  const first = removed[0] ?? 0;
  return {
    text: text.slice(0, from) + replaced + text.slice(to),
    selection:
      lines.length === 1
        ? { start: Math.max(from, sel.start - first), end: Math.max(from, sel.end - first) }
        : { start: from, end: from + replaced.length },
  };
}
