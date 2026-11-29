// Inline references to a task's attached files, e.g. `![screenshot](attachment:screenshot.png)`.
// The name is percent-encoded, parentheses and apostrophes included, so it can't end a markdown link early.
// Pure string code: the server, the client and the prompts all use it.

const SCHEME = "attachment:";
/** An `attachment:` URL as it appears in markdown: no spaces, quotes, brackets or angle brackets. */
const REF = /attachment:([^\s()[\]<>"'`]+)/g;

/** The most an attachment may weigh. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Upload chunk size: raw bytes per `attachment.upload-chunk` call (about 1.4 MB as base64). */
export const UPLOAD_CHUNK_BYTES = 1024 * 1024;
/** Read chunk size: a multiple of 3, so the base64 of consecutive chunks concatenates cleanly. */
export const READ_CHUNK_BYTES = 3 * 256 * 1024;
/** Bigger images show as a chip instead of inline (they travel as base64 data URIs). */
export const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

export function refUrl(name: string): string {
  return SCHEME + encodeURIComponent(name).replaceAll("(", "%28").replaceAll(")", "%29").replaceAll("'", "%27");
}

/** The attachment name an `attachment:` URL points at, or null for any other URL. */
export function parseRef(url: string): string | null {
  if (!url.startsWith(SCHEME)) return null;
  try {
    const name = decodeURIComponent(url.slice(SCHEME.length));
    return name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

/** The markdown that references an attachment: an image for images, a link otherwise. */
export function refMarkdown(name: string, image: boolean): string {
  const label = name.replace(/[[\]\\]/g, "\\$&");
  return `${image ? "!" : ""}[${label}](${refUrl(name)})`;
}

/** Splits markdown into code (fenced blocks and inline code spans) and everything else. */
export function splitCode(md: string): { code: boolean; text: string }[] {
  const parts: { code: boolean; text: string }[] = [];
  const push = (code: boolean, text: string) => {
    if (!text) return;
    const last = parts.at(-1);
    if (last && last.code === code) last.text += text;
    else parts.push({ code, text });
  };
  const lines = md.split(/(?<=\n)/);
  let fence: string | null = null;
  let prose = "";
  for (const line of lines) {
    if (fence) {
      push(true, line);
      if (new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`).test(line.replace(/\n$/, ""))) fence = null;
      continue;
    }
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    if (open) {
      splitInline(prose, push);
      prose = "";
      fence = open[1]!;
      push(true, line);
      continue;
    }
    prose += line;
  }
  splitInline(prose, push);
  return parts;
}

/** Inline code spans: a run of N backticks up to the next run of exactly N. */
function splitInline(text: string, push: (code: boolean, text: string) => void) {
  let i = 0;
  let start = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      i++;
      continue;
    }
    let n = 0;
    while (text[i + n] === "`") n++;
    const ticks = "`".repeat(n);
    let close = text.indexOf(ticks, i + n);
    while (close !== -1 && (text[close + n] === "`" || text[close - 1] === "`")) close = text.indexOf(ticks, close + 1);
    if (close === -1) {
      i += n;
      continue;
    }
    push(false, text.slice(start, i));
    push(true, text.slice(i, close + n));
    i = start = close + n;
  }
  push(false, text.slice(start));
}

/**
 * Rewrites each `attachment:` reference outside code. `fn` gets the attachment name and returns
 * the replacement for the whole URL, or null to leave it as it is.
 */
export function rewriteRefs(md: string, fn: (name: string) => string | null): string {
  return splitCode(md)
    .map((part) =>
      part.code
        ? part.text
        : part.text.replace(REF, (whole) => {
            const name = parseRef(whole);
            return name === null ? whole : (fn(name) ?? whole);
          }),
    )
    .join("");
}

/** The attachment names referenced outside code, in order of appearance (with repeats). */
export function referencedNames(md: string): string[] {
  const names: string[] = [];
  rewriteRefs(md, (name) => {
    names.push(name);
    return null;
  });
  return names;
}

/** Points references at the files themselves, for agents: `attachment:a.png` → `/data/…/a.png`. */
export function refsToPaths(md: string, files: readonly { name: string; path: string }[]): string {
  const byName = new Map(files.map((f) => [f.name, f.path]));
  return rewriteRefs(md, (name) => byName.get(name) ?? null);
}

/**
 * The reverse of `refsToPaths`, for what agents write back: a known file's absolute path
 * outside code becomes its reference again.
 */
export function pathsToRefs(md: string, files: readonly { name: string; path: string }[]): string {
  const longestFirst = [...files].sort((a, b) => b.path.length - a.path.length);
  if (longestFirst.length === 0) return md;
  return splitCode(md)
    .map((part) => {
      if (part.code) return part.text;
      let text = part.text;
      for (const f of longestFirst) text = text.replaceAll(f.path, refUrl(f.name));
      return text;
    })
    .join("");
}
