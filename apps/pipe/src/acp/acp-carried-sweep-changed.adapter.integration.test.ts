import { afterAll, expect, test } from "bun:test";
import { OTHER_ROW, ROW, SESSION, SWEEPS, UNRELATED } from "./_acp-carried-fixtures.ts";
import { putRow, tellingLease } from "./_acp-carried-gate.ts";
import { type CarriedWorld, inCarriedWorld, namesUnder, run, type Translator } from "./_acp-carried-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";

/*
 * What a sweep does with a folder that changes after the sweep read it and before it removes it, with the real
 * witnesses, hook, shims, shells, the host's own lease and process reads. A sweep reads a folder and asks after its
 * commands over more than one turn of the event loop, and proves the folder again at the turn that removes: its
 * owner record the one it read, and its records the ones it read, none more. Anything else keeps the folder.
 */

afterAll(endOwned);

const CHANGED = "changed while it was being swept";
/** Within one start a folder's lease is given to the take-over, which leaves the folder, and then to the sweep. */
const GIVEN_TO_SWEEP = 2;

/** A folder nobody holds whose one command has ended, and the unrelated translator whose start swept past it. */
interface Swept {
  readonly dir: string;
  readonly sweeper: Translator;
  /** Everything the folder held once `change` was made. */
  readonly changedTo: readonly string[] | undefined;
}

/**
 * A translator's command ends and the translator closes, leaving a folder nothing runs from. A translator of another
 * session starts, and its sweep looks at the folder. `change` is made to the folder once: at the turn of the event
 * loop after the sweep was given the folder's lease, so after it read the owner record and before it has read the
 * folder's records through and asked after its commands.
 */
async function sweptPast(world: CarriedWorld, change: (dir: string) => void): Promise<Swept> {
  const first = world.translator({ session: SESSION });
  const done = first.connect();
  const ended = await world.serve(done, { callId: "call-done", rowId: ROW, command: "echo ready" });
  if ((await ended.exited) !== 0) {
    throw new Error("the command did not end as it was run to");
  }
  first.witnesses.closeAll();
  const { dir } = done;
  let given = 0;
  let isSwept = false;
  let changing: Promise<readonly string[]> | undefined;
  const lease = tellingLease(dir, (): void => {
    given += 1;
    if (given === GIVEN_TO_SWEEP && !isSwept) {
      isSwept = true;
      setImmediate((): void => {
        change(dir);
        changing = namesUnder(dir);
      });
    }
  });
  const sweeper = world.translator({ session: UNRELATED, lease });
  // However long the host takes to give the folder's lease back, to the take-over and then to the sweep.
  await waitFor(
    async (): Promise<boolean> => {
      given = 0;
      await sweeper.witnesses.takeOver(SWEEPS).swept;
      return isSwept;
    },
    "the folder's lease given to the sweep",
    (): boolean => false,
  );
  return { dir, sweeper, changedTo: await changing };
}

test("a change to the owner, row contents or inventory since the sweep's read prevents deletion", async () => {
  for (const { label, change } of [
    {
      label: "has its owner record opened to others",
      change: (dir: string): void => run("chmod", "644", `${dir}/owner.json`),
    },
    {
      label: "has its row's record opened to others",
      change: (dir: string): void => run("chmod", "644", `${dir}/rows/${ROW}.json`),
    },
    {
      label: "comes to record another row",
      change: (dir: string): void => putRow(dir, ROW, { rowId: OTHER_ROW }),
    },
    {
      label: "has its row's record say another thing",
      change: (dir: string): void => putRow(dir, ROW, { isBackgrounded: false }),
    },
  ]) {
    await inCarriedWorld(async (world) => {
      const { dir, sweeper, changedTo } = await sweptPast(world, change);
      // The sweep found every command of the folder gone, and the folder otherwise at the turn it would have removed it.
      expect(
        sweeper.lines.filter((line) => line.includes(CHANGED)),
        label,
      ).toHaveLength(1);
      expect(changedTo, label).toContain("owner.json");
      expect(await namesUnder(dir), label).toEqual(changedTo ?? []);
    });
  }
});
