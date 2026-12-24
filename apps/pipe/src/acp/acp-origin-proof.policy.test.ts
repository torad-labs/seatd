import { expect, test } from "bun:test";
import { isRecordedHere, originScopeOf } from "./acp-carried-launches.policy.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";

/*
 * Whether a folder's launches were recorded on the machine that reads them, which is asked before anything is
 * concluded from them. A pid and a start name a process in one pid space on one boot; a boot that is over ended every
 * process of its machine, and of no other. So another boot is a reboot only where the records say which machine
 * they are of. A wrong row here calls a command that runs on another machine gone, and gives its records up.
 */

/** Two boots as Linux writes one, and the same two in capitals, which Linux never writes. */
const BOOT = "aaaaaaaa-1111-4111-8111-111111111111";
const EARLIER = "bbbbbbbb-2222-4222-8222-222222222222";
const CAPITAL = BOOT.toUpperCase();
const CAPITAL_EARLIER = EARLIER.toUpperCase();
/** Identities a platform writes for one that was never set: every bit clear, and every bit set. */
const NIL = "00000000-0000-0000-0000-000000000000";
const ALL_SET = "ffffffff-ffff-ffff-ffff-ffffffffffff";
/** Boots written as a UUID that Linux's kernel never makes: one of another version, and one of another variant. */
const TIMED = "cccccccc-3333-1333-8333-333333333333";
const OTHER_VARIANT = "cccccccc-3333-4333-c333-333333333333";

/** A Linux machine's pid space, named after the machine's own id; another machine's; and every Mac's. */
const MACHINE: FolderOrigin = {
  pidDomain: "linux:0123456789abcdef0123456789abcdef:pid:[4026531836]",
  bootId: BOOT,
};
const OTHER_MACHINE: FolderOrigin = {
  pidDomain: "linux:fedcba9876543210fedcba9876543210:pid:[4026531836]",
  bootId: BOOT,
};
const MAC: FolderOrigin = { pidDomain: "darwin", bootId: CAPITAL };

/** The same evidence must authorize the same decision whichever end supplied it. */
function proof(a: FolderOrigin, b: FolderOrigin): readonly unknown[] {
  const scope = originScopeOf(a, b);
  return [scope, isRecordedHere(scope), originScopeOf(b, a)];
}

const UNKNOWN = ["unknown", false, "unknown"];

test("a matching boot and pid space prove local origin, but only Linux kernel ids prove reboot", () => {
  for (const host of [MACHINE, MAC, { ...MACHINE, bootId: TIMED }]) {
    expect(proof(host, host), host.pidDomain).toEqual(["same", true, "same"]);
  }
  for (const [domain, recorded, here, scope] of [
    [MACHINE, EARLIER, BOOT, "rebooted"],
    [MACHINE, CAPITAL_EARLIER, BOOT, "unknown"],
    [MACHINE, EARLIER, CAPITAL, "unknown"],
    [MACHINE, CAPITAL, BOOT, "unknown"],
    [MACHINE, TIMED, BOOT, "unknown"],
    [MACHINE, OTHER_VARIANT, BOOT, "unknown"],
    [MACHINE, EARLIER, TIMED, "unknown"],
    [MAC, CAPITAL_EARLIER, CAPITAL, "unknown"],
    [MAC, EARLIER, BOOT, "unknown"],
  ] as const) {
    expect(
      proof({ ...domain, bootId: recorded }, { ...domain, bootId: here }),
      `${recorded} -> ${here}`,
    ).toEqual([scope, scope !== "unknown", scope]);
  }
  for (const other of [OTHER_MACHINE, { ...OTHER_MACHINE, bootId: EARLIER }, MAC]) {
    expect(proof(other, MACHINE), JSON.stringify(other)).toEqual(UNKNOWN);
  }
});

/** Text that is no boot's identity, as a record or a host may hold it. */
const NO_BOOTS: readonly (readonly [string, string])[] = [
  ["empty", ""],
  ["blank", "   "],
  ["cut short by one digit", BOOT.slice(0, -1)],
  ["cut to its first field", "aaaaaaaa"],
  ["without its dashes", BOOT.replaceAll("-", "")],
  ["with a digit no UUID has", `g${BOOT.slice(1)}`],
  ["with more after it", `${BOOT}-1111`],
  ["with its line's end", `${BOOT}\n`],
  ["in other words", "boot-1"],
  // Shaped as a UUID, and the identity of nothing: what a platform writes for a boot it never named.
  ["as every bit clear", NIL],
  ["as every bit set", ALL_SET],
  ["as every bit set, in capitals", ALL_SET.toUpperCase()],
];

/** Pid spaces that name no machine: every machine set up that way has the name. */
const NO_MACHINES: readonly string[] = [
  "pid:[1]",
  "linux",
  "linux::pid:[4026531836]",
  "linux:uninitialized:pid:[4026531836]",
  "linux:0123456789ABCDEF0123456789ABCDEF:pid:[4026531836]",
  "linux:0123456789abcdef0123456789abcdef:mnt:[4026531841]",
  "linux:0123456789abcdef0123456789abcdef:",
  "linux:0123456789abcdef0123456789abcdef:pid:[4026531836] ",
  "darwin:0123456789abcdef0123456789abcdef:pid:[4026531836]",
  "linux:00000000000000000000000000000000:pid:[4026531836]",
  "linux:ffffffffffffffffffffffffffffffff:pid:[4026531836]",
  "linux:0123456789abcdef0123456789abcdef:pid:[0]",
];

test("another boot in a pid space that names no machine is not a proven reboot", () => {
  for (const pidDomain of NO_MACHINES) {
    const host = { pidDomain, bootId: BOOT };
    expect(proof({ pidDomain, bootId: EARLIER }, host), pidDomain).toEqual(UNKNOWN);
    // The boot itself is the proof on the same boot, whatever the pid space is called.
    expect(proof(host, host), pidDomain).toEqual(["same", true, "same"]);
  }
});

test("missing evidence and malformed boot identities prove nothing even against themselves", () => {
  for (const missing of [
    { ...MACHINE, bootId: undefined },
    { ...MACHINE, pidDomain: undefined },
    { pidDomain: undefined, bootId: undefined },
    ...NO_BOOTS.flatMap(([, bootId]) => [
      { ...MACHINE, bootId },
      { ...MAC, bootId },
    ]),
  ]) {
    expect(proof(missing, MACHINE), JSON.stringify(missing)).toEqual(UNKNOWN);
    expect(proof(missing, missing), JSON.stringify(missing)).toEqual(UNKNOWN);
  }
});
