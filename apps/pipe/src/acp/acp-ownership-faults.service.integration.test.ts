import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { type Entry, entriesOf, type Swept, sceneOn, sweptOn } from "./_acp-ownership-faults-scene.ts";
import { onStage } from "./_acp-ownership-stage.ts";
import { sayWaits } from "./_acp-ownership-waits.ts";

/*
 * The evidence-fault sweep, beside the generated ownership model and made of its operations
 * (`_acp-ownership-faults-scene.ts`): real commands under a real session whose connection is lost, one row bound to
 * its launch and one waiting for a launch that never came. Every file the runtime folder then lists is evidence, and
 * the list is read from the folder, not written here: the owner record, each row's record, each name record, each
 * launch's arrival, and, where a translator died in the middle of a Stop, that stop's mark. For each file in turn it
 * is made refused, then cut before its final newline; a translator resumes the session and Desktop presses Stop.
 *
 * Either the Stop is refused and nothing is signalled, or the one command of the row's own invocation is ended and
 * no other. The waiting row has no command, so its Stop can only be refused; a row whose stop was begun and never
 * confirmed is not signalled again, whatever has become of the mark. Each row is also asked with nothing damaged,
 * where the bound row's Stop must do its work: a sweep that only ever saw refusals has shown nothing.
 */

afterAll(endOwned);
afterAll(sayWaits);

/** How many entries are played side by side. */
const LANES = 6;
/** The kinds of evidence a carried command's folder holds, each of which the sweep must have seen a file of. */
const KINDS: readonly Entry["kind"][] = ["owner", "row", "name", "arrival", "mark"];
const TEST_MS = 600_000;

/** The entries of the plain scene and of the marked one, read from one making of each. */
async function listed(): Promise<readonly Entry[]> {
  const entries: Entry[] = [];
  for (const isMarked of [false, true]) {
    await onStage(async (stage) => {
      const scene = await sceneOn(stage, { host: process, isMarked });
      entries.push(...(await entriesOf(scene, isMarked)));
    });
  }
  return entries;
}

/** Sweeps the entries, a few side by side, each on a scene of its own: nothing one leaves is there for the next. */
async function sweptEach(entries: readonly Entry[]): Promise<readonly Swept[]> {
  const swept: (Swept | undefined)[] = entries.map(() => undefined);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < entries.length) {
      const place = next;
      next += 1;
      const entry = entries[place];
      if (entry !== undefined) {
        await onStage(async (stage) => {
          const scene = await sceneOn(stage, { host: process, isMarked: entry.isMarked });
          swept[place] = await sweptOn(scene, entry);
        });
      }
    }
  };
  await Promise.all(Array.from({ length: LANES }, lane));
  return swept.filter((came) => came !== undefined);
}

function lineOf(swept: Swept): string {
  const { entry } = swept;
  let scene = "";
  if (entry.isMarked) {
    scene = ", a stop of the bound row begun before";
  }
  const what = `${entry.file || "nothing"} ${entry.damage}, Stop of the ${entry.asked} row${scene}`;
  return `${swept.verdict}: ${what}: ${swept.said}`;
}

test(
  "with each evidence file of a carried command's folder refused and then cut, a Stop of a bound row and of a waiting one is refused with nothing signalled, or ends the row's own command and no other",
  async () => {
    const entries = await listed();
    const swept = await sweptEach(entries);
    await Bun.write(Bun.stderr, `${swept.map(lineOf).toSorted().join("\n")}\n`);
    const kinds = new Set(entries.map((entry) => entry.kind));
    expect({
      wrong: swept.filter((came) => came.verdict === "wrong").map(lineOf),
      // The sweep saw the bound row's Stop do its work with nothing damaged, and saw a file of each kind.
      undamaged: swept.filter((came) => came.entry.damage === "intact").map((came) => came.verdict),
      kinds: KINDS.filter((kind) => !kinds.has(kind)),
    }).toEqual({ wrong: [], undamaged: ["right", "refused", "refused", "refused"], kinds: [] });
  },
  TEST_MS,
);
