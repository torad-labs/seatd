import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { atNextTurn, putRow, tellingLease } from "./_acp-carried-gate.ts";
import { type CarriedWorld, inCarriedWorld, namesUnder, run, type Translator } from "./_acp-carried-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * What a sweep does with a folder that changes after the sweep read it and before it removes it, with the real
 * witnesses, hook, shims, shells, the host's own lease and process reads. A sweep reads a folder and asks after its
 * commands over more than one turn of the event loop, and proves the folder again at the turn that removes: its
 * owner record the one it read, and its records the ones it read, none more. Anything else keeps the folder.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
const SWEEPS: AskedSession = { ...NO_ONE, resumeId: UNRELATED.id, launcher: OTHER_LAUNCHER };
const CHANGED = "changed while it was being swept";
/** Within one start a folder's lease is given to the take-over, which leaves the folder, and then to the sweep. */
const GIVEN_TO_SWEEP = 2;

/** A folder nobody holds whose one command has ended, and the unrelated translator whose start swept past it. */
interface Swept {
  readonly dir: string;
  readonly sweeper: Translator;
  /** Everything the folder held once `change` was made; nothing when no change was. */
  readonly changedTo: readonly string[] | undefined;
}

/**
 * A translator's command ends and the translator closes, leaving a folder nothing runs from. A translator of another
 * session starts, and its sweep looks at the folder. `change` is made to the folder once: at the turn of the event
 * loop after the sweep was given the folder's lease, so after it read the owner record and before it has read the
 * folder's records through and asked after its commands.
 */
async function sweptPast(world: CarriedWorld, change: ((dir: string) => void) | undefined): Promise<Swept> {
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
      atNextTurn((): void => {
        if (change !== undefined) {
          change(dir);
          changing = namesUnder(dir);
        }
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

test.each([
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
])(
  "a folder nothing runs from that $label after a sweep read it is not removed: everything in it stays as it then is",
  async ({ change }) => {
    await inCarriedWorld(async (world) => {
      const { dir, sweeper, changedTo } = await sweptPast(world, change);
      // The sweep found every command of the folder gone, and the folder otherwise at the turn it would have removed it.
      expect(sweeper.lines.filter((line) => line.includes(CHANGED))).toHaveLength(1);
      expect(changedTo).toContain("owner.json");
      expect(await namesUnder(dir)).toEqual(changedTo ?? []);
    });
  },
);

test("a folder nothing runs from that stays as a sweep read it is removed", async () => {
  await inCarriedWorld(async (world) => {
    const { dir, sweeper } = await sweptPast(world, undefined);
    expect(sweeper.lines.filter((line) => line.includes(CHANGED))).toEqual([]);
    expect(await Bun.file(`${dir}/owner.json`).exists()).toBe(false);
  });
});
