import { symlinkSync } from "node:fs";

/*
 * A folder laid out as this process's own /proc for the tests that write one: its `self` names this process's pid, as
 * a /proc mounted for this process's pid namespace does, and that pid's stat line is the one given.
 */

/** Writes `root`'s `self`, naming this process's pid, whose stat line is `stat`. */
export async function writeOwnSelf(root: string, stat: string): Promise<void> {
  await Bun.write(`${root}/${process.pid}/stat`, stat);
  symlinkSync(String(process.pid), `${root}/self`);
}
