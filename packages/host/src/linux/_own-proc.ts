import { symlinkSync } from "node:fs";

/*
 * A folder laid out as this process's own /proc for the tests that write one: its `self` names this process's pid, as
 * a /proc mounted for this process's pid namespace does. A table without it is read as another namespace's, whose
 * numbers name other processes (`proc-root.ts`).
 */

/** Makes `root`'s `self` name this process's pid, as this process's own /proc does. */
export function markOwnTable(root: string): void {
  symlinkSync(String(process.pid), `${root}/self`);
}

/** Writes `root`'s `self`, naming this process's pid, whose stat line is `stat`. */
export async function writeOwnSelf(root: string, stat: string): Promise<void> {
  await Bun.write(`${root}/${process.pid}/stat`, stat);
  markOwnTable(root);
}
