import { afterAll, expect, test } from "bun:test";
import { rowNumbered, SESSION, SWEEPS, UNRELATED } from "./_acp-carried-fixtures.ts";
import { type CarriedWorld, inCarriedWorld, unheld } from "./_acp-carried-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What one start's sweep reads, with the real witnesses, leases, records, hook, shims and real shells. A start reads
 * at most so many records over all the folders it sweeps. What a folder records is counted before any of it is read,
 * and taken from what the start has left: a folder with more than is left is not read at all and costs the start
 * nothing, so a smaller one after it is still swept, and the larger one is swept by a start that has enough. A folder
 * whose records are not known whole costs nothing either. The folders are told apart by what is left of them.
 */

afterAll(endOwned);

/** What a folder of one ended command costs a sweep: its row's record and its launch's. */
const ONE_COMMAND = 2;
/**
 * Folders nobody holds, in the order a sweep takes them (by name), the `index`th recording `commands[index]` commands
 * that have all ended: each is one a sweep removes when it reads it.
 */
async function sweepables(
  world: CarriedWorld,
  commands: readonly number[],
): Promise<readonly LaunchWitness[]> {
  const first = world.translator({ session: SESSION });
  const witnesses = commands
    .map(() => first.connect())
    .toSorted((one, other) => one.dir.localeCompare(other.dir));
  let made = 0;
  for (const [index, witness] of witnesses.entries()) {
    for (let command = 0; command < (commands[index] ?? 0); command += 1) {
      made += 1;
      const ended = await world.serve(witness, {
        callId: `call-${made}`,
        rowId: rowNumbered(made),
        command: "echo ready",
      });
      await ended.exited;
    }
  }
  first.witnesses.closeAll();
  await Promise.all(witnesses.map((witness) => unheld(witness.dir)));
  return witnesses;
}

async function leftOf(witnesses: readonly LaunchWitness[]): Promise<readonly boolean[]> {
  return await Promise.all(witnesses.map((witness) => Bun.file(`${witness.dir}/owner.json`).exists()));
}

test("a start sweeps the folders its bound of reads covers, in order: one that records more than is left is not read and costs nothing, so a smaller one after it is swept, and the larger is swept by a start that has enough", async () => {
  await inCarriedWorld(async (world) => {
    const witnesses = await sweepables(world, [1, 2, 1]);
    const sweeper = world.translator({
      session: UNRELATED,
      sweep: { folders: witnesses.length, reads: 2 * ONE_COMMAND },
    });

    await sweeper.witnesses.takeOver(SWEEPS).swept;
    expect(await leftOf(witnesses)).toEqual([false, true, false]);

    await sweeper.witnesses.takeOver(SWEEPS).swept;
    expect(await leftOf(witnesses)).toEqual([false, false, false]);
  });
});

test("a start that has read all it may sweeps nothing more, and a folder whose records are not known whole costs it nothing", async () => {
  await inCarriedWorld(async (world) => {
    const witnesses = await sweepables(world, [1, 1, 1]);
    const [stray] = witnesses;
    if (stray === undefined) {
      throw new Error("no folder was made");
    }
    // A name under its rows that is no record: what the folder records is then not known whole.
    await Bun.write(`${stray.dir}/rows/stray`, "");
    const sweeper = world.translator({
      session: UNRELATED,
      sweep: { folders: witnesses.length, reads: ONE_COMMAND },
    });

    await sweeper.witnesses.takeOver(SWEEPS).swept;
    // The first is kept and cost nothing; the second took all the start had; the third was not read.
    expect(await leftOf(witnesses)).toEqual([true, false, true]);

    await sweeper.witnesses.takeOver(SWEEPS).swept;
    expect(await leftOf(witnesses)).toEqual([true, false, false]);
  });
});
