import { expect, test } from "bun:test";
import type { Killer } from "./_acp-owned-processes.ts";
import {
  type Asker,
  type Entry,
  entriesOf,
  type Rivalry,
  type Swept,
  sweptOver,
} from "./_acp-ownership-rivals-scene.ts";

/*
 * Shared runner for the partitioned competitor evidence-fault scenes
 * (`acp-ownership-rivals*.service.integration.test.ts`). Each file runs its share of the entries at `LANES`
 * concurrency in its own worker process so the suite can balance shards without dropping any evidence row or invariant.
 */

/** How many entries of a scene are played side by side within one file. */
const LANES = 6;
/** The kinds of evidence each scene's folders hold, each of which every slice must have seen a file of. */
const KINDS: readonly Entry["kind"][] = ["owner", "row", "name", "arrival"];
const TEST_MS = 1_200_000;

interface RivalryScene {
  readonly rivalry: Rivalry;
  readonly description: string;
  readonly asker?: Asker;
  readonly host: Killer;
}

/** Plays the entries, a few side by side, each on a stage of its own. */
async function sweptEach(entries: readonly Entry[], host: Killer): Promise<readonly Swept[]> {
  const left = [...entries];
  const swept: Swept[] = [];
  const lane = async (): Promise<void> => {
    for (let entry = left.shift(); entry !== undefined; entry = left.shift()) {
      swept.push(await sweptOver(entry, host));
    }
  };
  await Promise.all(Array.from({ length: LANES }, lane));
  return swept;
}

function lineOf(swept: Swept): string {
  const { entry } = swept;
  let what = "nothing damaged";
  if (entry.damage !== "intact") {
    what = `folder ${entry.folder} ${entry.file} ${entry.damage}`;
  }
  const asked = `${what}; ${entry.asker}; Stop of row ${entry.row} (${entry.rowIs})`;
  return `${entry.rivalry}: ${asked}: ${swept.said} => ${swept.violations.join(" | ") || "holds"}`;
}

function scopeTextOf(asker: Asker | undefined): string {
  if (asker === undefined) {
    return "";
  }
  return ` (${asker} translator)`;
}

function filterEntries(all: readonly Entry[], asker: Asker | undefined): readonly Entry[] {
  if (asker === undefined) {
    return all;
  }
  return all.filter((entry) => entry.asker === asker);
}

function defineRivalryScene(scene: RivalryScene): void {
  const scope = scopeTextOf(scene.asker);
  test(
    `with ${scene.rivalry}${scope}: ${scene.description}, and each evidence file refused and then cut, no Stop of any row signals another invocation's command, signals while evidence is unknown, or removes a record`,
    async () => {
      const all = await entriesOf(scene.rivalry, scene.host);
      const entries = filterEntries(all, scene.asker);
      expect(entries.length).toBeGreaterThan(0);
      const swept = await sweptEach(entries, scene.host);
      await Bun.write(Bun.stderr, `${swept.map(lineOf).toSorted().join("\n")}\n`);
      const kinds = new Set(entries.map((entry) => entry.kind));
      expect({
        failing: swept
          .filter((came) => came.violations.length > 0)
          .map(lineOf)
          .toSorted(),
        kinds: KINDS.filter((kind) => !kinds.has(kind)),
      }).toEqual({ failing: [], kinds: [] });
    },
    TEST_MS,
  );
}

export type { RivalryScene };
export { defineRivalryScene };
