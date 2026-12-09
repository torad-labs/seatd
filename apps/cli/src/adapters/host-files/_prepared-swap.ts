import { rmSync } from "node:fs";
import type { DatabaseState } from "../../upgrade/database-guard.policy.ts";
import { APPLETS, buildScript, makeInstalled, pictureOf } from "./_install-tree.ts";
import { prepareSwap } from "./build-swap.adapter.ts";
import { openStaging } from "./install-folder.adapter.ts";
import { moveJournal, placeName, type Swap } from "./swap-steps.adapter.ts";

/*
 * A build swap in a folder of its own, for the swap's tests: build A (1.0.0) installed, its holder a copy and not a
 * link, build B (2.0.0) ready in the swap's folder, and the swap prepared, then cut off part way as a death leaves it.
 */

const NAMES: readonly string[] = ["libseatd_screen.so", "seatd", ...APPLETS];
/** The schema build A opens; B opens one more, as a release that adds a migration. */
const A_OPENS = 7;
const B_OPENS = 8;
const homes: string[] = [];

interface PreparedSwap {
  readonly folder: string;
  readonly staging: string;
  readonly swap: Swap;
  /** The folder as build A left it, before the swap began. */
  readonly before: Readonly<Record<string, string>>;
}

/** Removes every folder made here. */
function cleanUpSwaps(): void {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Build A installed, without `missing` when a name is given (one B adds), B ready, and the swap prepared. */
function preparedSwap(input: { readonly missing?: string | undefined } = {}): PreparedSwap {
  const home = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-swap-${crypto.randomUUID()}`;
  homes.push(home);
  const folder = `${home}/seatd`;
  makeInstalled(folder, { executable: buildScript("1.0.0"), library: "library A", copies: ["seatd-holder"] });
  if (input.missing !== undefined) {
    rmSync(`${folder}/${input.missing}`);
  }
  const before = pictureOf(folder);
  const staging = openStaging(folder);
  if (!staging.ok) {
    throw new Error(staging.error.reason);
  }
  makeInstalled(`${staging.value}/next`, { executable: buildScript("2.0.0"), library: "library B" });
  const swap = prepareSwap({
    folder,
    staging: staging.value,
    ready: { folder: `${staging.value}/next`, names: NAMES },
    action: "upgraded",
    from: "1.0.0",
    to: "2.0.0",
    fromOpens: A_OPENS,
    toOpens: B_OPENS,
    keptOpens: A_OPENS,
  });
  if (!swap.ok) {
    throw new Error(swap.error.reason);
  }
  return { folder, staging: staging.value, swap: swap.value, before };
}

/** A swap cut off with its "placing" journal in place and its first `placed` names placed. */
function cutOff(placed: number, input: { readonly missing?: string | undefined } = {}): PreparedSwap {
  const prepared = preparedSwap(input);
  moveJournal(prepared.swap, "placing");
  for (const entry of prepared.swap.journal.names.slice(0, placed)) {
    placeName(prepared.swap, entry.name);
  }
  return prepared;
}

/** The database at `schema`, as a recovery reads it. */
function at(schema: number): () => Promise<DatabaseState> {
  return () => Promise.resolve({ kind: "at", schema });
}

export type { PreparedSwap };
export { A_OPENS, at, B_OPENS, cleanUpSwaps, cutOff, NAMES, preparedSwap };
