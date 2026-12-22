/*
 * One line on the process's stderr, for what has no logger to go through. Once the terminal under stderr has closed,
 * the write fails: `Bun.stderr.write` answers with a rejected promise, and `process.stderr.write` leaves one of its
 * own behind. Either is an unhandled rejection, which ends a plain process and which a daemon or a holder logs.
 */

/** Says `line` on stderr, and drops it where stderr will not take it: there is nowhere else to say so. */
export function sayOnStderr(line: string): void {
  void Bun.stderr.write(`${line}\n`).catch((error: unknown): unknown => error);
}
