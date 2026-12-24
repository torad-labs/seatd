import { afterAll, expect, test } from "bun:test";
import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, servingIn, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type FolderSession, ownerOf, ownerTextOf } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * A Stop is made through a folder only while the folder is still the one its holder wrote
 * (`acp-carried-owner.policy.ts`), with the real witnesses, hook, shims, leases, shells and the host's own process
 * reads. Its holder is the translator that made it, or one that took it over and wrote its own session and launcher
 * on it: either holds the folder to the whole record it wrote. An owner record that comes to differ in one field,
 * the session or the launcher alone, is another record: the Stop answers that it could not be verified, nothing is
 * signalled, and the row is kept. The control is the same folder with its record as written, whose command is
 * stopped. What each case left running is asked of the system.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
/** A translator that resumes the session, started by a launcher it read alive. */
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;

/** The records a folder keeps, by their paths from it, sorted. */
async function recordsIn(witness: LaunchWitness): Promise<readonly string[]> {
  const names = await Array.fromAsync(new Bun.Glob("{rows,launches,names}/**").scan({ cwd: witness.dir }));
  return names.toSorted();
}

/** The owner record `text`, with its session changed and all else as it was written. */
function ofSession(text: string, change: (session: FolderSession) => FolderSession): string {
  const owner = ownerOf(text);
  if (owner === undefined) {
    throw new Error("the folder's owner record did not read as one");
  }
  return ownerTextOf({ ...owner, session: change(owner.session) });
}

/** A translator that resumes the session under another launcher, which its take-over writes on the folder. */
const RESUMED: FolderSession = { id: SESSION.id, launcher: OTHER_LAUNCHER };

/** How a translator comes to hold a folder with a command running: it made it, or took it over from the one that did. */
const MADE = { holder: "the translator that made it", isTakenOver: false };
const TAKEN = {
  holder: "a translator that took it over and wrote its own launcher on it",
  isTakenOver: true,
};

/** What its owner record comes to say while it is held, and what a Stop of its row then does to its command. */
interface Change {
  readonly change: string;
  damage(text: string): string;
  readonly outcome: "stopped" | "unverified";
  readonly isLeftRunning: boolean;
}

/** The control: held to the record its holder wrote, the row's command is stopped. */
const AS_WRITTEN: Change = {
  change: "is still the one its holder wrote",
  damage: (text: string): string => text,
  outcome: "stopped",
  isLeftRunning: false,
};
const OTHER_SESSION: Change = {
  change: "names another session, and all else as written",
  damage: (text: string): string => ofSession(text, (session) => ({ ...session, id: "session-b" })),
  outcome: "unverified",
  isLeftRunning: true,
};
const NO_LAUNCHER: Change = {
  change: "names no launcher, and all else as written",
  damage: (text: string): string => ofSession(text, (session) => ({ ...session, launcher: undefined })),
  outcome: "unverified",
  isLeftRunning: true,
};
/** The record as it was before the take-over: of the launcher that ran the session first, not the one written since. */
const EARLIER_LAUNCHER: Change = {
  change: "names the launcher that ran the session before, and all else as written",
  damage: (text: string): string => ofSession(text, (session) => ({ ...session, launcher: LAUNCHER })),
  outcome: "unverified",
  isLeftRunning: true,
};

test.each([
  { ...MADE, records: [AS_WRITTEN, OTHER_SESSION, NO_LAUNCHER] },
  { ...TAKEN, records: [AS_WRITTEN, OTHER_SESSION, NO_LAUNCHER, EARLIER_LAUNCHER] },
])(
  "$holder can signal only on the exact owner record it wrote and retains the row either way",
  async ({ isTakenOver, records }) => {
    for (const { change, damage, outcome, isLeftRunning } of records) {
      await inCarriedWorld(async (world) => {
        const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
        witness.close();
        let holder = first;
        if (isTakenOver) {
          first.witnesses.closeAll();
          holder = world.translator({ session: RESUMED });
          await taken(holder, { ...ASKED, launcher: OTHER_LAUNCHER }, ROW);
        }
        const { carried } = holder.witnesses;
        // Found running, on the record as its holder wrote it: the record changes only after.
        expect(await carried.stateOf(ROW), change).toEqual({ kind: "restored" });
        const owner = `${witness.dir}/owner.json`;
        const changed = damage(await Bun.file(owner).text());
        replacePrivateFileSync(owner, changed);
        const before = await recordsIn(witness);

        expect(await carried.stop(ROW), change).toEqual({ outcome });
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(shell.pid), change).toBe(isLeftRunning);
        // Whatever the Stop answered, nothing told the row its end: it is still recorded, and still held.
        expect(
          carried.rows().map((row) => row.rowId),
          change,
        ).toEqual([ROW]);
        expect(await recordsIn(witness), change).toEqual(before);
        expect(await Bun.file(owner).text(), change).toBe(changed);
      });
    }
  },
);
