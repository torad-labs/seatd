import { afterAll, expect, test } from "bun:test";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { hostBootId, hostPidDomain } from "../composition/platform.ts";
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
  sweptOn,
  UNVERIFIED,
} from "./_acp-origin-proof-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { type OriginScope, originScopeOf } from "./acp-carried-launches.policy.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";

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

/** A boot that reads as no boot's identity is not another boot, on the record's side or the host's, nor the same. */
const NO_BOOT: readonly Unproven[] = NO_BOOTS.flatMap((text) => {
  const none = at(MACHINE, text);
  return [
    { label: `on a boot its record names as '${text}'`, origin: none, host: REBOOTED },
    { label: `on another boot, by a host whose own boot reads '${text}'`, origin: RECORDED, host: none },
    { label: `on a boot that reads '${text}', as the host's own does`, origin: none, host: none },
  ];
});

test.each([...SAME_NAME, ...NO_BOOT])(
  "a command recorded $label is not called gone: its folder is not swept, its row is unknown, and it is sent nothing",
  async ({ origin, host }) => {
    await inCarriedWorld(async (world) => {
      const left = await leftRunning(world, { killer: process, origin });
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
      const left = await leftRunning(world, { killer: process, origin });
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

/** What another boot in this host's own pid space is: Linux names the machine by its id, and a Mac names none. */
const ANOTHER_BOOT_HERE = ofThisPlatform<OriginScope>({ linux: "rebooted", darwin: "unknown" });

test("the host these tests run on says its pid space as a real translator reads it: a reboot is proven on Linux alone", () => {
  const here = at(hostPidDomain(), hostBootId());
  expect(here.pidDomain).toBeDefined();
  expect(here.bootId).toBeDefined();
  expect(originScopeOf(here, here)).toBe("same");
  expect(originScopeOf(at(here.pidDomain, BEFORE), here)).toBe(ANOTHER_BOOT_HERE);
});
