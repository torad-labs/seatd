import { afterAll, expect, test } from "bun:test";
import { inCarriedWorld, namesUnder, rowsOf, taken } from "./_acp-carried-scene.ts";
import {
  at,
  BEFORE,
  leftRunning,
  MACHINE,
  NOW,
  REBOOTED,
  RECORDED,
  RESUMES,
  ROW,
  SESSION,
  sweptAway,
  sweptOn,
  UNVERIFIED,
} from "./_acp-origin-proof-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { arrivalLineOf } from "./acp-launch-identity.policy.ts";

/*
 * What a proven reboot of the machine retires, by how each launch was recorded, with real parts
 * (`_acp-origin-proof-scene.ts`). No process outlives its machine's boot, so a command this machine recorded as one
 * life of one pid is gone, and its folder may go. A record that says less is evidence of nothing that ended: an older
 * build's, one that names no process, a start given to the second, which names no one life, and a start in a form
 * this machine does not write, which was recorded on another. Each of those is kept, shown as of a state not known,
 * and sent nothing. So is a launch this machine did record as one life, where the boot or the machine its folder
 * names is one no system made: such a folder says nothing of which boot or machine it is of, so no reboot is proven.
 */

afterAll(endOwned);

const OLDER_BUILD = "State unknown: its record is from an older build, so it could not be verified.";
const UNRECORDED = "State unknown: its launch was not recorded, so it could not be verified.";

const INCONCLUSIVE = [
  {
    label: "an older build recorded",
    spoil: (path: string, launch: { readonly pid: number; readonly start: string }): Promise<unknown> =>
      Bun.write(path, `${launch.pid} ${launch.start}\n`),
    words: OLDER_BUILD,
    outcome: "unversioned",
  },
  {
    label: "names no process",
    spoil: (path: string): Promise<unknown> => Bun.write(path, "v1 not-a-pid ticks 1\n"),
    words: UNRECORDED,
    outcome: "unidentified",
  },
  {
    label: "was cut short",
    spoil: (path: string): Promise<unknown> => Bun.write(path, "v1 "),
    words: UNRECORDED,
    outcome: "unidentified",
  },
  // One process by its form, and no one life of it: a start to the second, and a start no Linux machine writes.
  {
    label: "gives its start to the second",
    spoil: (path: string, launch: { readonly pid: number }): Promise<unknown> =>
      Bun.write(path, arrivalLineOf({ pid: launch.pid, form: "ctime", start: "Tue Dec 15 00:00:00 2026" })),
    words: UNVERIFIED,
    outcome: "unverified",
  },
  {
    label: "gives its start in the form a Mac writes",
    spoil: (path: string, launch: { readonly pid: number; readonly start: string }): Promise<unknown> =>
      Bun.write(path, arrivalLineOf({ pid: launch.pid, form: "micros", start: launch.start })),
    words: UNVERIFIED,
    outcome: "unverified",
  },
] as const;

test("a proven reboot leaves an inconclusive launch unresolved, unsignalled and unswept", async () => {
  for (const { label, spoil, words, outcome } of INCONCLUSIVE) {
    await inCarriedWorld(async (world) => {
      const left = await leftRunning(world, { killer: process, origin: RECORDED, spoil });
      const before = await namesUnder(left.witness.dir);
      expect(before, label).toContain(`rows/${ROW}.json`);
      expect(await sweptOn(world, REBOOTED, left.witness.dir), label).toEqual(before);
      const next = world.translator({ session: SESSION, host: REBOOTED });
      await taken(next, RESUMES, ROW);
      const { carried } = next.witnesses;
      expect(await carried.stateOf(ROW), label).toEqual({ kind: "unresolved", words });
      expect(await carried.stop(ROW), label).toEqual({ outcome });
      expect(carried.watch(ROW), label).toBeUndefined();
      expect(rowsOf(next), label).toEqual([ROW]);
      expect(await namesUnder(left.witness.dir), label).toEqual(before);
      expect(await left.hasRunUnsignalled(), label).toBe(true);
    });
  }
});

/** The launch record as the shim of a Linux machine writes it, on whichever system these tests run. */
function asLinux(path: string, launch: { readonly pid: number; readonly start: string }): Promise<unknown> {
  return Bun.write(path, arrivalLineOf({ pid: launch.pid, form: "ticks", start: launch.start }));
}

test("after a proven reboot, a command this build recorded as one process is gone: no process of this boot is taken for it or signalled", async () => {
  await inCarriedWorld(async (world) => {
    // The pid and start it recorded name a shell that runs on this boot: another process, by what the record says.
    const left = await leftRunning(world, { killer: process, origin: RECORDED, spoil: asLinux });
    const next = world.translator({ session: SESSION, host: REBOOTED });
    await taken(next, RESUMES, ROW);
    const { carried } = next.witnesses;
    expect(await carried.stateOf(ROW)).toEqual({ kind: "gone" });
    expect(await carried.stop(ROW)).toEqual({ outcome: "none" });
    expect(carried.watch(ROW)).toBeUndefined();
    expect(await left.hasRunUnsignalled()).toBe(true);
  });
});

test("after a proven reboot, a folder nobody holds whose every command this build recorded is swept", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftRunning(world, { killer: process, origin: RECORDED, spoil: asLinux });
    await sweptAway(world, REBOOTED, left.witness.dir);
    expect(await left.hasRunUnsignalled()).toBe(true);
  });
});

/** What a platform writes for an identity it never set: every bit clear, and every bit set. */
const NIL = "00000000-0000-0000-0000-000000000000";
const ALL_SET = "ffffffff-ffff-ffff-ffff-ffffffffffff";
/** A boot written as a UUID of another version than the one Linux's kernel makes its boots' at random. */
const TIMED = "22222222-2222-1222-8222-222222222222";
/** A Linux pid space named after a machine id that was never set. */
const UNSET_MACHINE = "linux:00000000000000000000000000000000:pid:[4026531836]";
const ALL_SET_MACHINE = "linux:ffffffffffffffffffffffffffffffff:pid:[4026531836]";

test("even a Linux launch record cannot prove a reboot with an invalid boot or machine identity", async () => {
  for (const { label, origin, host } of [
    { label: "names its boot as every bit clear", origin: at(MACHINE, NIL), host: REBOOTED },
    { label: "names its boot as every bit set", origin: at(MACHINE, ALL_SET), host: REBOOTED },
    { label: "names its boot as no kernel makes one", origin: at(MACHINE, TIMED), host: REBOOTED },
    {
      label: "names, as its host does, a machine whose id is every bit clear",
      origin: at(UNSET_MACHINE, BEFORE),
      host: at(UNSET_MACHINE, NOW),
    },
    {
      label: "names, as its host does, a machine whose id is every bit set",
      origin: at(ALL_SET_MACHINE, BEFORE),
      host: at(ALL_SET_MACHINE, NOW),
    },
  ]) {
    await inCarriedWorld(async (world) => {
      // Recorded as a Linux machine records one life of one pid: all that keeps it is what its folder says of itself.
      const left = await leftRunning(world, { killer: process, origin, spoil: asLinux });
      const before = await namesUnder(left.witness.dir);
      expect(before, label).toContain(`rows/${ROW}.json`);
      // A translator of another session sweeps, and takes nothing over.
      expect(await sweptOn(world, host, left.witness.dir), label).toEqual(before);
      const next = world.translator({ session: SESSION, host });
      await taken(next, RESUMES, ROW);
      const { carried } = next.witnesses;
      expect(await carried.stateOf(ROW), label).toEqual({ kind: "unresolved", words: UNVERIFIED });
      expect(await carried.stop(ROW), label).toEqual({ outcome: "unverified" });
      expect(carried.watch(ROW), label).toBeUndefined();
      expect(rowsOf(next), label).toEqual([ROW]);
      expect(await left.hasRunUnsignalled(), label).toBe(true);
    });
  }
});
