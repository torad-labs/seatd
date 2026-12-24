import { afterAll, expect, test } from "bun:test";
import { hostBootId, hostFolderLease, hostPidDomain } from "../composition/platform.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, namesUnder, type Translator } from "./_acp-carried-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * A folder that records nothing is still somebody's: a translator makes it when its connection opens, before any
 * command is started, and holds it by a lease that only its own machine sees. So a folder nobody here holds is
 * removed only when its launches are proven to be this machine's (`acp-origin-proof.adapter.integration.test.ts`),
 * and this is the case nothing else keeps: no command, so no record to be unsure of. The folder is a real one, left
 * by a translator in a process of its own that was killed outright with its connection open.
 */

afterAll(endOwned);

const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
const SWEEPS: AskedSession = { ...NO_ONE, resumeId: UNRELATED.id, launcher: OTHER_LAUNCHER };

/** Waits until nobody holds the folder: a lease the host took back may be refused for a moment more. */
async function unheld(dir: string): Promise<void> {
  await waitFor(
    (): boolean => {
      const lease = hostFolderLease()?.take(dir);
      if (lease?.ok === true) {
        lease.value.release();
      }
      return lease?.ok === true;
    },
    "the folder's lease given back",
    (): boolean => false,
  );
}

async function sweepTwice(sweeper: Translator): Promise<void> {
  await sweeper.witnesses.takeOver(SWEEPS).swept;
  await sweeper.witnesses.takeOver(SWEEPS).swept;
}

test("an empty folder survives all unproven hosts until swept by its own machine", async () => {
  await inCarriedWorld(async (world) => {
    const first = await world.process(SESSION);
    const witness = await first.connect();
    await first.kill();
    await unheld(witness.dir);
    const before = await namesUnder(witness.dir);
    expect(before).toContain("owner.json");
    expect(before.filter((name) => name.startsWith("rows/") || name.startsWith("launches/"))).toEqual([]);
    for (const { label, host } of [
      {
        label: "another machine",
        host: { pidDomain: "linux:fedcba9876543210fedcba9876543210:pid:[4026531836]", bootId: hostBootId() },
      },
      {
        label: "a Mac on another boot",
        host: { pidDomain: "darwin", bootId: "22222222-2222-4222-8222-222222222222" },
      },
      { label: "a host whose boot nothing names", host: { pidDomain: hostPidDomain(), bootId: undefined } },
      { label: "a host whose pid space nothing names", host: { pidDomain: undefined, bootId: hostBootId() } },
    ]) {
      const elsewhere = world.translator({ session: UNRELATED, host });
      await sweepTwice(elsewhere);
      elsewhere.witnesses.closeAll();
      expect(await Bun.file(`${witness.dir}/owner.json`).exists(), label).toBe(true);
      expect(await namesUnder(witness.dir), label).toEqual(before);
      await unheld(witness.dir);
    }
    // Where it was recorded was all that kept it: a translator that says where it really runs removes it.
    const here = world.translator({ session: UNRELATED });
    await waitFor(
      async (): Promise<boolean> => {
        await here.witnesses.takeOver(SWEEPS).swept;
        return !(await Bun.file(`${witness.dir}/owner.json`).exists());
      },
      "the folder swept",
      (): boolean => false,
    );
  });
});
