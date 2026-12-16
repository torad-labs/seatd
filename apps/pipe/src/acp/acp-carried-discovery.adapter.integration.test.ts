import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, launchFileOf, rowsOf, run, servingIn, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * What a translator says of what an earlier one left when it cannot look at all of it, with the real witnesses,
 * leases, records, hook, shims and a real shell. A folder that is there and cannot be looked at, and a recovery root
 * that cannot be listed, each leave what was left unknown: a row is then said to be one that could not be looked up,
 * never one that is nowhere. A root that is not there is known to hold nothing. Once what was refused can be read, the
 * row is found where it is, and a translator that starts then takes it over.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** Anybody may enter it: it is not this user's own any more, and nothing under it is read. */
const ANYBODY_ENTERS = "755";
const OWNER_ONLY = "700";

test.each([
  { label: "the session's own folder cannot be looked at", refused: "folder" },
  { label: "the recovery root cannot be listed when the translator starts", refused: "root" },
] as const)(
  "while $label, its row is said to be one that could not be looked up, never one that is nowhere; nothing of it is removed, and once it can be read a translator that starts takes it over and stops its command",
  async ({ refused }) => {
    await inCarriedWorld(async (world) => {
      const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
      const arrival = launchFileOf(witness, "call-a").path;
      first.witnesses.closeAll();
      const places = { folder: witness.dir, root: world.folders };
      const place = places[refused];

      run("chmod", ANYBODY_ENTERS, place);
      try {
        const next = world.translator({ session: SESSION });
        await next.witnesses.takeOver(ASKED).swept;
        expect(rowsOf(next)).toEqual([]);
        expect(await next.witnesses.carried.whereIs(ROW)).toBe("unread");
        expect(next.lines.filter((line) => line.includes("could not all be listed"))).toHaveLength(1);

        run("chmod", OWNER_ONLY, place);
        // Read now, the row is where it was left, in a folder this translator does not hold.
        expect(await next.witnesses.carried.whereIs(ROW)).toBe("elsewhere");
      } finally {
        run("chmod", OWNER_ONLY, place);
      }
      expect(await Bun.file(`${witness.dir}/owner.json`).exists()).toBe(true);
      expect(await Bun.file(arrival).exists()).toBe(true);
      expect(isProcessRunning(shell.pid)).toBe(true);

      const later = world.translator({ session: SESSION });
      await taken(later, ASKED, ROW);
      expect(await later.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
      expect(await later.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
      await shell.exited;
      expect(shell.signalCode).toBe("SIGTERM");
    });
  },
);

test("a recovery root that is not there holds nothing, and a row is then known to be nowhere", async () => {
  await inCarriedWorld(async (world) => {
    const translator = world.translator({ session: SESSION });
    run("rm", "-r", world.folders);
    await translator.witnesses.takeOver(ASKED).swept;
    expect(await translator.witnesses.carried.whereIs(ROW)).toBe("absent");
    expect(translator.lines.filter((line) => line.includes("could not all be listed"))).toEqual([]);
  });
});
