import { afterAll, expect, test } from "bun:test";
import { ASKED, noteFiller, rowNumbered, SESSION } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, rowsOf, unheld } from "./_acp-carried-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";

/*
 * A session's folders are taken over whatever number of folders lie beside them: which folders are a session's is
 * decided by looking at every folder under the recovery root, never at a sample of them. The earlier translator is a
 * process of its own that is killed, as one that crashes is, so nothing but the host gives its leases back and the
 * one take-over the later translator makes at its start finds every folder free. With the real witnesses, leases,
 * records, hook, shims and a real shell.
 */

afterAll(endOwned);

/** The session's own folders, each recording one row. */
const OWN_FOLDERS = 40;
/** More folders of nobody's than a listing of the root was once cut off at. */
const OTHER_FOLDERS = 1100;
const MANY_TEST_MS = 60_000;

test(
  "every folder of a session is taken over at one start, and its command stopped, though more folders than a listing was once cut off at lie beside them",
  async () => {
    await inCarriedWorld(async (world) => {
      const earlier = await world.process(SESSION);
      for (let index = 1; index < OWN_FOLDERS; index += 1) {
        noteFiller(await earlier.connect(), index);
      }
      // One of its folders records a command a real shell runs.
      const last = await earlier.connect();
      const shell = await world.serve(last, { callId: "call-a", rowId: rowNumbered(0) });
      // Everything it was told is done before it dies, with its connections open, as a translator that crashes.
      await earlier.rows();
      await earlier.kill();
      await unheld(last.dir);
      const others = Array.from(
        { length: OTHER_FOLDERS },
        () => `seatd-pipe-launches-${crypto.randomUUID()}`,
      );
      await Bun.$`mkdir ${others}`.cwd(world.folders).quiet();
      await Bun.$`chmod 700 ${others}`.cwd(world.folders).quiet();

      const next = world.translator({ session: SESSION });
      // Once, as a translator does at its start: nothing is asked again.
      await next.witnesses.takeOver(ASKED).taken;

      const expected = Array.from({ length: OWN_FOLDERS }, (_, index) => rowNumbered(index));
      expect(rowsOf(next).toSorted()).toEqual(expected);
      expect(next.lines.filter((line) => line.includes("could not all be listed"))).toEqual([]);
      expect(await next.witnesses.carried.stop(rowNumbered(0))).toEqual({ outcome: "stopped" });
      await shell.exited;
      expect(shell.signalCode).toBe("SIGTERM");
    });
  },
  MANY_TEST_MS,
);
