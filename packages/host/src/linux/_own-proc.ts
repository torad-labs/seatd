import { symlinkSync } from "node:fs";
import { run } from "../posix/_socket-files.ts";
import type { ProcessFacts } from "../process-facts.port.ts";
import { createLinuxProcessFacts } from "./process-facts.adapter.ts";

/*
 * A folder laid out as this process's own /proc for the tests that write one: its `self` names this process's pid, as
 * a /proc mounted for this process's pid namespace does. A table without it is read as another namespace's, whose
 * numbers name other processes (`proc-root.ts`).
 */

/** Makes `root`'s `self` name this process's pid, as this process's own /proc does. */
export function markOwnTable(root: string): void {
  symlinkSync(String(process.pid), `${root}/self`);
}

/** Writes `root`'s `self`, naming this process's pid, with a stat line of its own. */
export async function writeOwnSelf(root: string): Promise<void> {
  await Bun.write(`${root}/${process.pid}/stat`, "1 (self) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0\n");
  markOwnTable(root);
}

/** Runs `body` over a private /proc that holds this process alone, with one reader made before anything else is there. */
export async function withProc(body: (root: string, facts: ProcessFacts) => Promise<void>): Promise<void> {
  const root = `/tmp/seatd-proc-root-${crypto.randomUUID()}`;
  try {
    await writeOwnSelf(root);
    await body(root, createLinuxProcessFacts({ procRoot: root }));
  } finally {
    await run(["rm", "-rf", "--", root]);
  }
}
