import { afterAll, expect, test } from "bun:test";
import { hostFolderLease } from "../composition/platform.ts";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, rowsOf } from "./_acp-carried-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * A session's folders are taken over whatever number of folders lie beside them: which folders are a session's is
 * decided by looking at every folder under the recovery root, never at a sample of them. The earlier translator is a
 * process of its own that is killed, as one that crashes is, so nothing but the host gives its leases back and the
 * one take-over the later translator makes at its start finds every folder free. With the real witnesses, leases,
 * records, hook, shims and a real shell.
 */

afterAll(endOwned);

const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** The session's own folders, each recording one row. */
const OWN_FOLDERS = 40;
/** More folders of nobody's than a listing of the root was once cut off at. */
const OTHER_FOLDERS = 1100;
/** The digits of the last part of a row's id. */
const ID_TAIL = 12;
const MANY_TEST_MS = 60_000;

function rowNumbered(index: number): string {
  return `acp-task-00000000-0000-4000-9000-${String(index).padStart(ID_TAIL, "0")}`;
}

/** Waits until nobody holds the folder: the host has taken back what the dead translator held. */
async function unheld(dir: string): Promise<void> {
  await waitFor(
    (): boolean => {
      const lease = hostFolderLease()?.take(dir);
      if (lease?.ok === true) {
        lease.value.release();
      }
      return lease?.ok === true;
    },
    "the dead translator's lease given back",
    (): boolean => false,
  );
}

test(
  "every folder of a session is taken over at one start, and its command stopped, though more folders than a listing was once cut off at lie beside them",
  async () => {
    await inCarriedWorld(async (world) => {
      const earlier = await world.process(SESSION);
      for (let index = 1; index < OWN_FOLDERS; index += 1) {
        const witness = await earlier.connect();
        witness.noteRow?.({
          rowId: rowNumbered(index),
          toolUseId: `call-${index}`,
          launchName: `call-${index}`,
          launch: undefined,
          taskType: "local_bash",
          isBackgrounded: true,
          description: "a command",
        });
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
