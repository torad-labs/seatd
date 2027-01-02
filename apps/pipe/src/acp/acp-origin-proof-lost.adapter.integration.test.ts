import { afterAll, expect, test } from "bun:test";
import { ASKED, ROW, SESSION } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, namesUnder, rowsOf, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import {
  type Left,
  leftRunning,
  REBOOTED,
  RECORDED,
  runningBeside,
  sweptOn,
} from "./_acp-origin-proof-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";

/*
 * A record that is lost proves nothing, with real parts (`_acp-origin-proof-scene.ts`). A command's launch record
 * says which process it is, and its folder's owner record says where that was recorded and whose it is. With either
 * gone, nothing is known of the command: whether the record went before anything was concluded from it or after the
 * command had been found running, on the boot it was recorded on or after a proven reboot of the machine. It is then
 * never called gone, its folder is never swept, and no Stop is given for it. The control is the same command with
 * its records whole: the translator that resumes its session stops it, and another session's command runs on.
 */

afterAll(endOwned);

const UNRECORDED = "State unknown: its launch was not recorded, so it could not be verified.";

/** This machine on the boot it runs now: where every translator here reads the folder. */
const HERE: FolderOrigin = REBOOTED;

/** A record a folder keeps of its command, how the folder is left without it, and what its row is then. */
interface Loss {
  readonly record: string;
  lose(left: Left): Promise<void>;
  readonly rows: readonly string[];
  readonly state: { readonly kind: "unresolved"; readonly words: string } | undefined;
  readonly stop: { readonly outcome: "unidentified" } | undefined;
}

const LOSSES: readonly Loss[] = [
  {
    record: "its launch record",
    lose: (left: Left): Promise<void> => Bun.file(left.launchPath).delete(),
    // The folder is still its session's, and its row is shown: as a command nothing is known of.
    rows: [ROW],
    state: { kind: "unresolved", words: UNRECORDED },
    stop: { outcome: "unidentified" },
  },
  {
    record: "its folder's owner record",
    lose: (left: Left): Promise<void> => Bun.file(`${left.witness.dir}/owner.json`).delete(),
    // Nothing says whose the folder is, or where its launches were recorded: nobody takes it.
    rows: [],
    state: undefined,
    stop: undefined,
  },
];

/** Where the folder's launches were recorded, as the translators that come upon it see it. */
const RECORDINGS: readonly { readonly boot: string; readonly origin: FolderOrigin }[] = [
  { boot: "on the boot it was recorded on", origin: HERE },
  { boot: "after a proven reboot of its machine", origin: RECORDED },
];

test("a missing record at recovery forbids both sweeping and stopping on either boot", async () => {
  for (const { record, lose, rows, state, stop } of LOSSES) {
    for (const { boot, origin } of RECORDINGS) {
      const label = `${record} lost ${boot}`;
      await inCarriedWorld(async (world) => {
        const left = await leftRunning(world, { killer: process, origin });
        await lose(left);
        const kept = await namesUnder(left.witness.dir);
        expect(kept, label).toContain(`rows/${ROW}.json`);
        expect(await sweptOn(world, HERE, left.witness.dir), label).toEqual(kept);
        const next = world.translator({ session: SESSION, host: HERE });
        // A lease just given back may be refused once.
        await next.witnesses.takeOver(ASKED).swept;
        await next.witnesses.takeOver(ASKED).swept;
        const { carried } = next.witnesses;
        expect(rowsOf(next), label).toEqual(rows);
        expect(await carried.stateOf(ROW), label).toEqual(state);
        expect(await carried.stop(ROW), label).toEqual(stop);
        expect(await left.hasRunUnsignalled(), label).toBe(true);
      });
    }
  }
});

test("a record lost after restoration invalidates the live proof and is still missing on the next recovery", async () => {
  for (const { record, lose, rows, state, stop } of LOSSES) {
    await inCarriedWorld(async (world) => {
      const left = await leftRunning(world, { killer: process, origin: HERE });
      const holder = world.translator({ session: SESSION, host: HERE });
      await taken(holder, ASKED, ROW);
      const { carried } = holder.witnesses;
      expect(await carried.stateOf(ROW), record).toEqual({ kind: "restored" });
      await lose(left);
      expect((await carried.stateOf(ROW))?.kind, record).not.toBe("gone");
      for (const row of rows) {
        expect(await carried.stateOf(row), record).toEqual(state);
        expect(await carried.stop(row), record).toEqual(stop);
        expect(rowsOf(holder), record).toEqual(rows);
      }
      holder.witnesses.closeAll();
      const kept = await namesUnder(left.witness.dir);
      expect(kept, record).toContain(`rows/${ROW}.json`);
      expect(await sweptOn(world, HERE, left.witness.dir), record).toEqual(kept);
      const later = world.translator({ session: SESSION, host: HERE });
      await later.witnesses.takeOver(ASKED).swept;
      await later.witnesses.takeOver(ASKED).swept;
      expect(rowsOf(later), record).toEqual(rows);
      expect(await later.witnesses.carried.stateOf(ROW), record).toEqual(state);
      expect(await later.witnesses.carried.stop(ROW), record).toEqual(stop);
      expect(await left.hasRunUnsignalled(), record).toBe(true);
    });
  }
});

test("a command whose records are whole is taken over by the translator that resumes its session: its Stop ends that command, and no other", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftRunning(world, { killer: process, origin: HERE, isStoppable: true });
    const beside = await runningBeside(world, { killer: process, origin: HERE });
    const next = world.translator({ session: SESSION, host: HERE });
    await taken(next, ASKED, ROW);
    const { carried } = next.witnesses;
    expect(rowsOf(next)).toEqual([ROW]);
    expect(await carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(await carried.stop(ROW)).toEqual({ outcome: "stopped" });
    expect([left.shell.pid, beside.pid].map((pid) => isProcessRunning(pid))).toEqual([false, true]);
  });
});
