import type { WaitRequest } from "./ball.ts";

/** The most of a request's text the tracker holds. A permission request past it is a cut request. */
export const REQUEST_TEXT_MAX = 8000;
/** The longest one-line form a Needs you row shows whole, with one-click Allow. */
export const REQUEST_ROW_MAX = 300;

/** A request's text on one line: each line break marked, so a command's next line can't read as more arguments to the last one. Its inner spacing stays, since that's what runs. */
export function requestLine(text: string): string {
  return text
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ⏎ ");
}

/** Whether a Needs you row can show all that Allow would approve. */
export function fitsRow(request: Pick<WaitRequest, "summary" | "cut">): boolean {
  return !request.cut && requestLine(request.summary ?? "").length <= REQUEST_ROW_MAX;
}
