import { afterAll, expect, test } from "bun:test";
import { inCarriedWorld, namesUnder, rowsOf, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import {
  type Left,
  leftRunning,
  REBOOTED,
  RECORDED,
  RESUMES,
  ROW,
  runningBeside,
  SESSION,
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

test.each(LOSSES.flatMap((loss) => RECORDINGS.map((recording) => ({ ...loss, ...recording }))))(
  "a command that has lost $record before anything is concluded from it, $boot, is not called gone: its folder is kept, and it is sent nothing",
  async ({ lose, origin, rows, state, stop }) => {
    await inCarriedWorld(async (world) => {
      const left = await leftRunning(world, { killer: process, origin });
      await lose(left);
      const before = await namesUnder(left.witness.dir);
      expect(await sweptOn(world, HERE, left.witness.dir)).toEqual(before);
      const next = world.translator({ session: SESSION, host: HERE });
      // Asked twice: a lease just given back may be refused once.
      await next.witnesses.takeOver(RESUMES).swept;
      await next.witnesses.takeOver(RESUMES).swept;
      const { carried } = next.witnesses;
      expect(rowsOf(next)).toEqual(rows);
      expect(await carried.stateOf(ROW)).toEqual(state);
      expect(await carried.stop(ROW)).toEqual(stop);
      expect(await left.hasRunUnsignalled()).toBe(true);
    });
  },
);

test("a command that loses its launch record after it was found running is not called gone, and its Stop is refused: its folder is kept, and it is sent nothing", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftRunning(world, { killer: process, origin: HERE });
    const next = world.translator({ session: SESSION, host: HERE });
    await taken(next, RESUMES, ROW);
    const { carried } = next.witnesses;
    expect(await carried.stateOf(ROW)).toEqual({ kind: "restored" });
    await Bun.file(left.launchPath).delete();
    // What was true a moment ago is not kept: the record is asked again, and it says nothing now.
    expect(await carried.stateOf(ROW)).toEqual({ kind: "unresolved", words: UNRECORDED });
    expect(await carried.stop(ROW)).toEqual({ outcome: "unidentified" });
    expect(rowsOf(next)).toEqual([ROW]);
    next.witnesses.closeAll();
    const kept = await namesUnder(left.witness.dir);
    expect(kept).toContain(`rows/${ROW}.json`);
    expect(await sweptOn(world, HERE, left.witness.dir)).toEqual(kept);
    expect(await left.hasRunUnsignalled()).toBe(true);
  });
});

test("a command whose folder loses its owner record after it was found running is not called gone: once let go, its folder is nobody's to sweep or take", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftRunning(world, { killer: process, origin: HERE });
    const next = world.translator({ session: SESSION, host: HERE });
    await taken(next, RESUMES, ROW);
    expect(await next.witnesses.carried.stateOf(ROW)).toEqual({ kind: "restored" });
    await Bun.file(`${left.witness.dir}/owner.json`).delete();
    expect((await next.witnesses.carried.stateOf(ROW))?.kind).not.toBe("gone");
    next.witnesses.closeAll();
    const kept = await namesUnder(left.witness.dir);
    expect(kept).toContain(`rows/${ROW}.json`);
    expect(await sweptOn(world, HERE, left.witness.dir)).toEqual(kept);
    // Nothing says whose it is any more: a translator that resumes its session takes no row, and has no Stop for it.
    const later = world.translator({ session: SESSION, host: HERE });
    await later.witnesses.takeOver(RESUMES).swept;
    await later.witnesses.takeOver(RESUMES).swept;
    expect(rowsOf(later)).toEqual([]);
    expect(await later.witnesses.carried.stop(ROW)).toBeUndefined();
    expect(await left.hasRunUnsignalled()).toBe(true);
  });
});

test("a command whose records are whole is taken over by the translator that resumes its session: its Stop ends that command, and no other", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftRunning(world, { killer: process, origin: HERE, isStoppable: true });
    const beside = await runningBeside(world, { killer: process, origin: HERE });
    const next = world.translator({ session: SESSION, host: HERE });
    await taken(next, RESUMES, ROW);
    const { carried } = next.witnesses;
    expect(rowsOf(next)).toEqual([ROW]);
    expect(await carried.stateOf(ROW)).toEqual({ kind: "restored" });
    expect(await carried.stop(ROW)).toEqual({ outcome: "stopped" });
    expect([left.shell.pid, beside.pid].map((pid) => isProcessRunning(pid))).toEqual([false, true]);
  });
});
