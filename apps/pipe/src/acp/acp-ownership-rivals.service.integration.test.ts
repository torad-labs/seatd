import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { type Entry, entriesOf, type Rivalry, type Swept, sweptOver } from "./_acp-ownership-rivals-scene.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * The sweep of evidence faults among competitors, beside the generated ownership model and judged by its invariants
 * (`_acp-ownership-rivals-scene.ts`). The plain sweep (`acp-ownership-faults.service.integration.test.ts`) has one
 * claimant to each command, so a record nobody can read can only make a Stop refuse. Here a second row has a word to
 * say of the same id or the same launch, and a record that cannot be read may be the one that says it.
 *
 * For each scene, every file its folders list is evidence, and the list is read from the folders, not written here.
 * Each file in turn is made refused, then cut before its final newline; Stop is then pressed on each row the run
 * knows, once of the translator that lost the connections and once of one that resumes the session after the damage.
 * A Stop may signal only the command of the invocation its row names (invariant 1), nothing at all while evidence on
 * its way is unknown (invariant 2), and no record is removed while whose it is cannot be read (invariant 5); the
 * model's other two invariants are checked with them. Each row is also asked with nothing damaged.
 */

afterAll(endOwned);
afterAll(sayWaits);

/** How many entries of a scene are played side by side. */
const LANES = 6;
/** The kinds of evidence each scene's folders hold, each of which the sweep must have seen a file of. */
const KINDS: readonly Entry["kind"][] = ["owner", "row", "name", "arrival"];
const TEST_MS = 1_200_000;

const SCENES: readonly (readonly [Rivalry, string])[] = [
  [
    "duplicate",
    "a row id that two folders of one session record, each bound to a running command of its own",
  ],
  ["claim", "one launch with a row bound to it and a row of another name waiting for it"],
  ["reuse", "a call id used again while its first use's row is bound to that use's command"],
];

/** Plays the entries, a few side by side, each on a scene of its own. */
async function sweptEach(entries: readonly Entry[]): Promise<readonly Swept[]> {
  const left = [...entries];
  const swept: Swept[] = [];
  const lane = async (): Promise<void> => {
    for (let entry = left.shift(); entry !== undefined; entry = left.shift()) {
      swept.push(await sweptOver(entry, process));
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

test.each(SCENES)(
  "with %s: %s, and each evidence file refused and then cut, no Stop of any row signals another invocation's command, signals while evidence is unknown, or removes a record",
  async (rivalry) => {
    const entries = await entriesOf(rivalry, process);
    const swept = await sweptEach(entries);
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
