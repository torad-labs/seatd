import { afterAll, expect, test } from "bun:test";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { hostBootId, hostFolderLease, hostPidDomain } from "../composition/platform.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import {
  type CarriedWorld,
  inCarriedWorld,
  launchFileOf,
  namesUnder,
  rowsOf,
  taken,
} from "./_acp-carried-scene.ts";
import { heard, isProcessRunning, type Launched, ownGroup } from "./_acp-launch-witness-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import { type AskedSession, type OriginScope, originScopeOf } from "./acp-carried-launches.policy.ts";
import type { FolderOrigin, FolderSession } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What is concluded from a folder's records by where they were recorded, with its real parts: the witnesses, the
 * hook, the shims, the records, the host's own lease and process reads, and a real shell that says each stop signal
 * it is sent. A command is called gone, and its folder removed, only when the records are proven to be this
 * machine's and name one process as this build writes one. Records of another machine, of a machine nothing names,
 * of a pid space whose name is no machine's, and of an older build are kept exactly as they are, shown as of a
 * state not known, and their command is sent nothing: it may be running where this host cannot see it.
 *
 * Where a translator runs is what it is told (`host`), as a real one is told by its platform: the machine's own id
 * on Linux, the one name every Mac has on macOS. So each case runs on either system.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
const RESUMES: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const SWEEPS: AskedSession = { ...NO_ONE, resumeId: UNRELATED.id, launcher: OTHER_LAUNCHER };
const CALL = "call-a";
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";

/** A Linux machine's pid space, named after the machine's own id; another machine's; and every Mac's. */
const MACHINE = "linux:0123456789abcdef0123456789abcdef:pid:[4026531836]";
const OTHER_MACHINE = "linux:fedcba9876543210fedcba9876543210:pid:[4026531836]";
const MAC = "darwin";
const NOW = "boot-now";
const BEFORE = "boot-before";

const UNVERIFIED = "State unknown: it could not be verified whether this command still runs.";
const OLDER_BUILD = "State unknown: its record is from an older build, so it could not be verified.";
const UNRECORDED = "State unknown: its launch was not recorded, so it could not be verified.";

/** A command that runs on, in a folder nobody holds any more. */
interface Left {
  readonly witness: LaunchWitness;
  readonly shell: Launched;
  /** Ends the command, the test's own doing: whether it ran until then and was never sent a stop signal. */
  hasRunUnsignalled(): Promise<boolean>;
}

/**
 * Waits until nobody holds the folder: a lease just given back may be refused for a moment
 * (`_acp-carried-scene.ts`).
 */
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

/**
 * A translator on a host that says `origin` runs a command and ends while it runs; `spoil` then rewrites the
 * command's launch record, for a record that is not this build's.
 */
async function leftRunning(
  world: CarriedWorld,
  origin: FolderOrigin,
  spoil: (
    path: string,
    launch: { readonly pid: number; readonly start: string },
  ) => Promise<unknown> = (): Promise<unknown> => Promise.resolve(),
): Promise<Left> {
  const first = world.translator({ session: SESSION, host: origin });
  const witness = first.connect();
  const shell = await world.serve(witness, { callId: CALL, rowId: ROW, command: COUNTING });
  const said = heard(shell);
  const endGroup = ownGroup(process, shell);
  const launch = launchFileOf(witness, CALL);
  await spoil(launch.path, { pid: shell.pid, start: launch.start });
  first.witnesses.closeAll();
  await unheld(witness.dir);
  return {
    witness,
    shell,
    hasRunUnsignalled: async (): Promise<boolean> => {
      const isRunningStill = isProcessRunning(shell.pid);
      endGroup();
      return isRunningStill && !(await said.rest()).split("\n").includes("term");
    },
  };
}

/**
 * A translator of another session on `host` sweeps, twice, with the folder's lease to be had: the folder as it is
 * after.
 */
async function sweptOn(world: CarriedWorld, host: FolderOrigin, dir: string): Promise<readonly string[]> {
  const other = world.translator({ session: UNRELATED, host });
  await other.witnesses.takeOver(SWEEPS).swept;
  await other.witnesses.takeOver(SWEEPS).swept;
  other.witnesses.closeAll();
  await unheld(dir);
  return namesUnder(dir);
}

/** Waits until a translator of another session on `host` has swept the folder away, sweeping again until then. */
async function sweptAway(world: CarriedWorld, host: FolderOrigin, dir: string): Promise<void> {
  const other = world.translator({ session: UNRELATED, host });
  await waitFor(
    async (): Promise<boolean> => {
      await other.witnesses.takeOver(SWEEPS).swept;
      return !(await Bun.file(`${dir}/owner.json`).exists());
    },
    "the folder swept",
    (): boolean => false,
  );
}

interface Unproven {
  readonly label: string;
  readonly origin: FolderOrigin;
  readonly host: FolderOrigin;
}

/** A pid space named after a machine id nothing wrote, and one named by its namespace alone: neither says a machine. */
const UNWRITTEN = "linux:uninitialized:pid:[4026531836]";
const BARE = "pid:[4026531836]";

function at(pidDomain: string | undefined, bootId: string | undefined): FolderOrigin {
  return { pidDomain, bootId };
}

const SAME_NAME: readonly Unproven[] = [
  {
    label: "on another boot of a Mac, which may be another Mac",
    origin: at(MAC, BEFORE),
    host: at(MAC, NOW),
  },
  { label: "on a boot its record does not name", origin: at(MACHINE, undefined), host: at(MACHINE, NOW) },
  {
    label: "on another boot, under a machine id nothing wrote",
    origin: at(UNWRITTEN, BEFORE),
    host: at(UNWRITTEN, NOW),
  },
  {
    label: "on another boot, in a pid space named by its namespace alone",
    origin: at(BARE, BEFORE),
    host: at(BARE, NOW),
  },
];

test.each(SAME_NAME)(
  "a command recorded $label is not called gone: its folder is not swept, its row is unknown, and it is sent nothing",
  async ({ origin, host }) => {
    await inCarriedWorld(async (world) => {
      const left = await leftRunning(world, origin);
      const before = await namesUnder(left.witness.dir);
      expect(before).toContain(`rows/${ROW}.json`);
      expect(await sweptOn(world, host, left.witness.dir)).toEqual(before);
      // The translator that resumes its session is shown the row, and told nothing it cannot know.
      const next = world.translator({ session: SESSION, host });
      await taken(next, RESUMES, ROW);
      const { carried } = next.witnesses;
      expect(await carried.stateOf(ROW)).toEqual({ kind: "unresolved", words: UNVERIFIED });
      expect(await carried.stop(ROW)).toEqual({ outcome: "unverified" });
      expect(carried.watch(ROW)).toBeUndefined();
      expect(rowsOf(next)).toEqual([ROW]);
      expect(await left.hasRunUnsignalled()).toBe(true);
    });
  },
);

const ELSEWHERE: readonly Unproven[] = [
  { label: "on another machine", origin: at(OTHER_MACHINE, BEFORE), host: at(MACHINE, NOW) },
  {
    label: "on another machine whose boot reads as this one's",
    origin: at(OTHER_MACHINE, NOW),
    host: at(MACHINE, NOW),
  },
  { label: "on a Mac, read on a Linux machine", origin: at(MAC, BEFORE), host: at(MACHINE, NOW) },
  { label: "in a pid space its record does not name", origin: at(undefined, BEFORE), host: at(MACHINE, NOW) },
];

test.each(ELSEWHERE)(
  "a folder recorded $label is nobody's here: it is not swept, not taken over, and its command is sent nothing",
  async ({ origin, host }) => {
    await inCarriedWorld(async (world) => {
      const left = await leftRunning(world, origin);
      const before = await namesUnder(left.witness.dir);
      expect(before).toContain(`rows/${ROW}.json`);
      expect(await sweptOn(world, host, left.witness.dir)).toEqual(before);
      const next = world.translator({ session: SESSION, host });
      await next.witnesses.takeOver(RESUMES).swept;
      await next.witnesses.takeOver(RESUMES).swept;
      expect(rowsOf(next)).toEqual([]);
      expect(await next.witnesses.carried.stop(ROW)).toBeUndefined();
      expect(await namesUnder(left.witness.dir)).toEqual(before);
      expect(await left.hasRunUnsignalled()).toBe(true);
    });
  },
);

/** This very machine, by its own id, on the boot after the one the folder was recorded on. */
const RECORDED = at(MACHINE, BEFORE);
const REBOOTED = at(MACHINE, NOW);

/** What another boot in this host's own pid space is: Linux names the machine by its id, and a Mac names none. */
const ANOTHER_BOOT_HERE = ofThisPlatform<OriginScope>({ linux: "rebooted", darwin: "unknown" });

test("the host these tests run on says its pid space as a real translator reads it: a reboot is proven on Linux alone", () => {
  const here = at(hostPidDomain(), hostBootId());
  expect(here.pidDomain).toBeDefined();
  expect(here.bootId).toBeDefined();
  expect(originScopeOf(here, here)).toBe("same");
  expect(originScopeOf(at(here.pidDomain, "another-boot"), here)).toBe(ANOTHER_BOOT_HERE);
});

test.each([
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
])(
  "after a proven reboot, a command whose launch record $label is still not called gone: its folder is kept and its row unknown",
  async ({ spoil, words, outcome }) => {
    await inCarriedWorld(async (world) => {
      const left = await leftRunning(world, RECORDED, spoil);
      const before = await namesUnder(left.witness.dir);
      expect(await sweptOn(world, REBOOTED, left.witness.dir)).toEqual(before);
      const next = world.translator({ session: SESSION, host: REBOOTED });
      await taken(next, RESUMES, ROW);
      const { carried } = next.witnesses;
      expect(await carried.stateOf(ROW)).toEqual({ kind: "unresolved", words });
      expect(await carried.stop(ROW)).toEqual({ outcome });
      expect(rowsOf(next)).toEqual([ROW]);
      expect(await left.hasRunUnsignalled()).toBe(true);
    });
  },
);

test("after a proven reboot, a command this build recorded as one process is gone: no process of this boot is taken for it or signalled", async () => {
  await inCarriedWorld(async (world) => {
    // The pid and start it recorded name a shell that runs on this boot: another process, by what the record says.
    const left = await leftRunning(world, RECORDED);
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
    const left = await leftRunning(world, RECORDED);
    await sweptAway(world, REBOOTED, left.witness.dir);
    expect(await left.hasRunUnsignalled()).toBe(true);
  });
});
