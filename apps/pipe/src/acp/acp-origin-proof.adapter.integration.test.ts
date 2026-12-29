import { afterAll, expect, test } from "bun:test";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { hostBootId, hostPidDomain } from "../composition/platform.ts";
import { ASKED, ROW, SESSION } from "./_acp-carried-fixtures.ts";
import { inCarriedWorld, namesUnder, rowsOf, taken } from "./_acp-carried-scene.ts";
import {
  at,
  BEFORE,
  leftRunning,
  MACHINE,
  NOW,
  REBOOTED,
  RECORDED,
  sweptOn,
  UNVERIFIED,
} from "./_acp-origin-proof-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { originScopeOf } from "./acp-carried-launches.policy.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";
import type { RecordScope } from "./acp-command-stop.policy.ts";

/*
 * What is concluded from a folder's records by where they were recorded, with its real parts
 * (`_acp-origin-proof-scene.ts`). A command is called gone, and its folder removed, only when the records are proven
 * to be this machine's. Records of another machine, of a machine nothing names, of a pid space whose name is no
 * machine's, and of a boot whose identity is none are kept exactly as they are, shown as of a state not known, and
 * their command is sent nothing: it may be running where this host cannot see it. What a proven reboot then retires,
 * by how each launch was recorded, is `acp-origin-proof-reboot.adapter.integration.test.ts`.
 */

afterAll(endOwned);

/** Another machine's pid space, and every Mac's. */
const OTHER_MACHINE = "linux:fedcba9876543210fedcba9876543210:pid:[4026531836]";
const MAC = "darwin";
/**
 * Text that is no boot's identity: empty, blank, a boot's cut short, other words, and the two a platform writes for
 * a boot it never named, every bit clear and every bit set.
 */
const NO_BOOTS = [
  "",
  "   ",
  BEFORE.slice(0, -1),
  "boot-before",
  "00000000-0000-0000-0000-000000000000",
  "ffffffff-ffff-ffff-ffff-ffffffffffff",
];

interface Unproven {
  readonly label: string;
  readonly origin: FolderOrigin;
  readonly host: FolderOrigin;
}

/** A pid space named after a machine id nothing wrote, and one named by its namespace alone: neither says a machine. */
const UNWRITTEN = "linux:uninitialized:pid:[4026531836]";
const BARE = "pid:[4026531836]";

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

/** Exercise every host reading against the same recovered folder and the same live command. */
interface Recovery {
  readonly label: string;
  readonly origin: FolderOrigin;
  readonly hosts: readonly FolderOrigin[];
}
const UNCERTAIN_ORIGINS: readonly { readonly why: string; readonly records: readonly Recovery[] }[] = [
  {
    why: "a pid space or host without boot proof",
    records: [
      ...SAME_NAME.map(({ label, origin, host }) => ({ label, origin, hosts: [host] })),
      { label: "host missing proof", origin: RECORDED, hosts: NO_BOOTS.map((boot) => at(MACHINE, boot)) },
    ],
  },
  {
    why: "an invalid boot in the record",
    records: NO_BOOTS.map((boot) => {
      const origin = at(MACHINE, boot);
      return { label: `invalid boot id ${JSON.stringify(boot)}`, origin, hosts: [REBOOTED, origin] };
    }),
  },
];

test.each(UNCERTAIN_ORIGINS)("$why never proves reboot, even after another recovery", async ({ records }) => {
  for (const { label, origin, hosts } of records) {
    await inCarriedWorld(async (world) => {
      const left = await leftRunning(world, { killer: process, origin });
      const before = await namesUnder(left.witness.dir);
      expect(before, label).toContain(`rows/${ROW}.json`);
      for (const host of hosts) {
        const reading = `${label}: ${JSON.stringify(host)}`;
        expect(await sweptOn(world, host, left.witness.dir), reading).toEqual(before);
        const next = world.translator({ session: SESSION, host });
        const { swept } = await taken(next, ASKED, ROW);
        const { carried } = next.witnesses;
        expect(await carried.stateOf(ROW), reading).toEqual({ kind: "unresolved", words: UNVERIFIED });
        expect(await carried.stop(ROW), reading).toEqual({ outcome: "unverified" });
        expect(carried.watch(ROW), reading).toBeUndefined();
        expect(rowsOf(next), reading).toEqual([ROW]);
        await swept;
        next.witnesses.closeAll();
        expect(await namesUnder(left.witness.dir), reading).toEqual(before);
      }
      expect(await left.hasRunUnsignalled(), label).toBe(true);
    });
  }
});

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

test("a folder outside this pid space is never swept, taken over or signalled", async () => {
  for (const { label, origin, host } of ELSEWHERE) {
    await inCarriedWorld(async (world) => {
      const left = await leftRunning(world, { killer: process, origin });
      const before = await namesUnder(left.witness.dir);
      expect(before, label).toContain(`rows/${ROW}.json`);
      expect(await sweptOn(world, host, left.witness.dir), label).toEqual(before);
      const next = world.translator({ session: SESSION, host });
      await next.witnesses.takeOver(ASKED).swept;
      await next.witnesses.takeOver(ASKED).swept;
      expect(rowsOf(next), label).toEqual([]);
      expect(await next.witnesses.carried.stop(ROW), label).toBeUndefined();
      expect(await namesUnder(left.witness.dir), label).toEqual(before);
      expect(await left.hasRunUnsignalled(), label).toBe(true);
    });
  }
});

/** What another boot in this host's own pid space is: Linux names the machine by its id, and a Mac names none. */
const ANOTHER_BOOT_HERE = ofThisPlatform<RecordScope>({ linux: "rebooted", darwin: "unknown" });

test("the host these tests run on says its pid space as a real translator reads it: a reboot is proven on Linux alone", () => {
  const here = at(hostPidDomain(), hostBootId());
  expect(here.pidDomain).toBeDefined();
  expect(here.bootId).toBeDefined();
  expect(originScopeOf(here, here)).toBe("same");
  expect(originScopeOf(at(here.pidDomain, BEFORE), here)).toBe(ANOTHER_BOOT_HERE);
});
