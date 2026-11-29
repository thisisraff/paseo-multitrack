import { splitCode } from "./attachment-refs.ts";

// Task-list checkboxes (`- [ ]` / `- [x]`) are numbered in document order, outside code. The
// renderer numbers them the same way while walking marked's tokens; a test pins the agreement.

/** marked only makes a task item of `[ ]`/`[x]` followed by spaces and some content. */
const TASK_LINE = /^((?:\s{0,3}>\s?)*\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])\] +\S/;

/** Where each checkbox's mark (the space or `x`) sits in the text, in order. */
function checkboxMarks(md: string): number[] {
  const marks: number[] = [];
  let offset = 0;
  for (const part of splitCode(md)) {
    if (!part.code) {
      let lineStart = 0;
      for (const line of part.text.split("\n")) {
        // Only lines that start in prose: a code span ending mid-line isn't a line start.
        const startsLine = offset + lineStart === 0 || md[offset + lineStart - 1] === "\n";
        const m = startsLine ? TASK_LINE.exec(line) : null;
        if (m) marks.push(offset + lineStart + m[1]!.length);
        lineStart += line.length + 1;
      }
    }
    offset += part.text.length;
  }
  return marks;
}

export function countTasks(md: string): number {
  return checkboxMarks(md).length;
}

/** Flips the `index`-th checkbox. Returns the text unchanged when there's no such checkbox. */
export function toggleTask(md: string, index: number): string {
  const at = checkboxMarks(md)[index];
  if (at === undefined) return md;
  const flipped = md[at] === " " ? "x" : " ";
  return md.slice(0, at) + flipped + md.slice(at + 1);
}
