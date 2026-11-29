/** A script step's outcome message: the verdict, then the output's tail fenced so no backticks inside can close it. */
export function scriptReport(command: string, code: number, tail: string | null): string {
  const verdict = code === 0 ? `\`${command}\` passed` : `\`${command}\` failed (exit ${code})`;
  if (!tail) return verdict;
  const longest = Math.max(0, ...[...tail.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${verdict}\n\n${fence}\n${tail}\n${fence}`;
}

/** How many of the output's last lines a script run's ball carries: what a 6-line preview can show under the verdict. */
const BALL_LINES = 3;

/** A finished script run's ball message: the verdict, then the output's very last lines, so a preview or a Needs you row reads the result. */
export function scriptBallMessage(command: string, code: number, tail: string | null): string {
  return scriptReport(command, code, tail ? tail.split("\n").slice(-BALL_LINES).join("\n") : null);
}
