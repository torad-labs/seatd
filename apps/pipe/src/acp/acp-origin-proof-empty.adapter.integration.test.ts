import { afterAll, expect, test } from "bun:test";
import { hostBootId, hostPidDomain } from "../composition/platform.ts";
import { SESSION } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, namesUnder, unheld } from "./_acp-carried-scene.ts";
import { sweptAway, sweptOn } from "./_acp-origin-proof-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";

/*
 * A folder that records nothing is still somebody's: a translator makes it when its connection opens, before any
 * command is started, and holds it by a lease that only its own machine sees. So a folder nobody here holds is
 * removed only when its launches are proven to be this machine's (`acp-origin-proof.adapter.integration.test.ts`),
 * and this is the case nothing else keeps: no command, so no record to be unsure of. The folder is a real one, left
 * by a translator in a process of its own that was killed outright with its connection open.
 */

afterAll(endOwned);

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
      expect(await sweptOn(world, host, witness.dir), label).toEqual(before);
    }
    // Where it was recorded was all that kept it: a translator that says where it really runs removes it.
    await sweptAway(world, { pidDomain: hostPidDomain(), bootId: hostBootId() }, witness.dir);
  });
});
