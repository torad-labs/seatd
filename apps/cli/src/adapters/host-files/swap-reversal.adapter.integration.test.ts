import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { pictureOf } from "./_install-tree.ts";
import { A_OPENS, at, B_OPENS, cleanUpSwaps, cutOff, NAMES, type PreparedSwap } from "./_prepared-swap.ts";
import { entryAt } from "./folder-entry.adapter.ts";
import { recoverSwap } from "./swap-recovery.adapter.ts";
import { duplicateEntry, placeName, restoreName } from "./swap-steps.adapter.ts";

/*
 * A recovery cut off part way, and the next one sent the other way because the database moved in between: whichever
 * way the last one goes, the folder holds that build whole and nothing of either is lost. Build A lacks a name B adds,
 * so a name that was not there before is undone too. The first recovery is played with the steps undoSwap and
 * finishSwap take, stopped where a death would stop them.
 */

/** The name A lacks and B adds. */
const ADDED: string = NAMES.at(-1) ?? "";
const ALL: number = NAMES.length;
const HALF: number = Math.floor(ALL / 2);
/** The folder after a swap that was never cut off finished: B in place, A in `.seatd-previous`. */
let finished: Readonly<Record<string, string>> = {};

beforeAll(async () => {
  const { folder } = cutOff(ALL, { missing: ADDED });
  await recoverSwap(folder, { database: at(B_OPENS) });
  finished = pictureOf(folder);
});

afterAll(cleanUpSwaps);

/** A recovery going back, cut off once it put `restored` names back, last placed first, as undoSwap goes. */
function undoCut({ swap }: PreparedSwap, restored: number): void {
  for (const entry of [...swap.journal.names].reverse().slice(0, restored)) {
    restoreName(swap, entry);
  }
}

/** A recovery going back, cut off inside its next name: the new entry kept in `next/`, the old one not yet back. */
function undoCutInside(prepared: PreparedSwap, restored: number): void {
  undoCut(prepared, restored);
  const entry = [...prepared.swap.journal.names].reverse()[restored];
  if (entry === undefined) {
    throw new Error(`no name ${restored} to cut inside`);
  }
  duplicateEntry(`${prepared.folder}/${entry.name}`, `${prepared.staging}/next/${entry.name}`);
}

/** A recovery going forward, cut off once it placed `placed` of the names still waiting, as finishSwap goes. */
function finishCut({ swap, staging }: PreparedSwap, placed: number): void {
  const waiting = swap.journal.names.filter(
    (entry) => entryAt(`${staging}/next/${entry.name}`).kind !== "absent",
  );
  for (const entry of waiting.slice(0, placed)) {
    placeName(swap, entry.name);
  }
}

/** The swap's own files left in the folder, which a settled one leaves none of. */
function leftovers(folder: string): readonly string[] {
  return readdirSync(folder).filter((name) => name.startsWith(".seatd-upgrade"));
}

/** How a recovery settled a swap: its outcome, the folder after it, and the swap's files left in it. */
interface Settled {
  readonly kind: string;
  readonly picture: Readonly<Record<string, string>>;
  readonly left: readonly string[];
}

/** How a recovery the database sends `toward` settled `prepared`: its outcome, the folder, and the swap's leftovers. */
async function settled(
  prepared: PreparedSwap,
  toward: number,
): Promise<{
  readonly kind: string;
  readonly picture: Readonly<Record<string, string>>;
  readonly left: readonly string[];
}> {
  const recovered = await recoverSwap(prepared.folder, { database: at(toward) });
  let kind = "refused";
  if (recovered.ok) {
    kind = recovered.value?.kind ?? "nothing";
  }
  return { kind, picture: pictureOf(prepared.folder), left: leftovers(prepared.folder) };
}

/** Finished whole: B in place, A in `.seatd-previous`, as a swap never cut off leaves it. */
function finishedWhole(): Settled {
  return { kind: "finished", picture: finished, left: [] };
}

/** Undone whole: A in place, as it was before the swap, without the name B adds. */
function undoneWhole(prepared: PreparedSwap): Settled {
  return { kind: "undone", picture: prepared.before, left: [] };
}

describe("a swap never cut off", () => {
  test("finished, holds B in place and A whole in .seatd-previous: the folder every forward case must match", () => {
    const { before } = cutOff(0, { missing: ADDED });

    for (const [path, entry] of Object.entries(before)) {
      expect(finished[`/.seatd-previous${path}`]).toBe(entry);
    }
    expect(finished["/.seatd-previous/.database-schema"]).toBe(`file 644: ${A_OPENS}\n`);
    expect(finished[`/.seatd-previous/${ADDED}`]).toBeUndefined();
    expect(finished[`/${ADDED}`]).toBe("link -> seatd");
    expect(finished["/seatd-holder"]).toBe("link -> seatd");
  });
});

describe("a recovery going back, cut off part way, then sent forward", () => {
  test.each(Array.from({ length: ALL + 1 }, (_unused, index) => [index]))(
    "after putting %i names back is finished: B whole in place, A whole kept",
    async (restored) => {
      const prepared = cutOff(ALL, { missing: ADDED });
      undoCut(prepared, restored);

      expect(await settled(prepared, B_OPENS)).toEqual(finishedWhole());
    },
  );

  test.each(Array.from({ length: ALL - 1 }, (_unused, index) => [index + 1]))(
    "inside name %i, its new entry kept and its old one not yet back, is finished: B whole, A whole kept",
    async (restored) => {
      const prepared = cutOff(ALL, { missing: ADDED });
      undoCutInside(prepared, restored);

      expect(await settled(prepared, B_OPENS)).toEqual(finishedWhole());
    },
  );

  test("from a placing cut off half way is finished too", async () => {
    const prepared = cutOff(HALF, { missing: ADDED });
    undoCut(prepared, ALL);

    expect(await settled(prepared, B_OPENS)).toEqual(finishedWhole());
  });
});

describe("a recovery going forward, cut off part way, then sent back", () => {
  test.each(Array.from({ length: HALF + 1 }, (_unused, index) => [index]))(
    "after placing %i names again is undone: A whole in place, without the name B adds",
    async (placed) => {
      const prepared = cutOff(ALL, { missing: ADDED });
      undoCut(prepared, HALF);
      finishCut(prepared, placed);

      expect(await settled(prepared, A_OPENS)).toEqual(undoneWhole(prepared));
    },
  );

  test.each(Array.from({ length: ALL - 1 }, (_unused, index) => [index + 1]))(
    "after a recovery going back was cut inside name %i is undone",
    async (restored) => {
      const prepared = cutOff(ALL, { missing: ADDED });
      undoCutInside(prepared, restored);

      expect(await settled(prepared, A_OPENS)).toEqual(undoneWhole(prepared));
    },
  );
});
