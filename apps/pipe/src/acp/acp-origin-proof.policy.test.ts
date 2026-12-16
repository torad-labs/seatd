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

test.each([
  { origin: MACHINE, host: MACHINE, scope: "same" },
  { origin: MAC, host: MAC, scope: "same" },
  // Another boot is a reboot only where the pid space says which machine it is of.
  { origin: { ...MACHINE, bootId: EARLIER }, host: MACHINE, scope: "rebooted" },
  // Every Mac's pid space has one name: another boot may be another Mac's, with its commands running there.
  { origin: { ...MAC, bootId: CAPITAL_EARLIER }, host: MAC, scope: "unknown" },
  { origin: { ...MAC, bootId: EARLIER }, host: { ...MAC, bootId: BOOT }, scope: "unknown" },
  // Foreign: another machine's, on any boot.
  { origin: { ...OTHER_MACHINE, bootId: EARLIER }, host: MACHINE, scope: "unknown" },
  { origin: OTHER_MACHINE, host: MACHINE, scope: "unknown" },
  { origin: MAC, host: MACHINE, scope: "unknown" },
  // Missing, on either side.
  { origin: { ...MACHINE, bootId: undefined }, host: MACHINE, scope: "unknown" },
  { origin: { ...MACHINE, pidDomain: undefined }, host: MACHINE, scope: "unknown" },
  { origin: MACHINE, host: { ...MACHINE, bootId: undefined }, scope: "unknown" },
  { origin: MACHINE, host: { ...MACHINE, pidDomain: undefined }, scope: "unknown" },
  // Two unknowns that are equal are not a match.
  {
    origin: { pidDomain: undefined, bootId: undefined },
    host: { pidDomain: undefined, bootId: undefined },
    scope: "unknown",
  },
  { origin: { ...MACHINE, bootId: undefined }, host: { ...MACHINE, bootId: undefined }, scope: "unknown" },
  // A reboot is proven between two boots as Linux writes them: one in capitals was not written by this machine.
  { origin: { ...MACHINE, bootId: CAPITAL_EARLIER }, host: MACHINE, scope: "unknown" },
  { origin: { ...MACHINE, bootId: EARLIER }, host: { ...MACHINE, bootId: CAPITAL }, scope: "unknown" },
  // Nor is this boot's own identity in capitals this boot: no process is matched on it.
  { origin: { ...MACHINE, bootId: CAPITAL }, host: MACHINE, scope: "unknown" },
  // Nor is a UUID Linux's kernel never makes one of its boots, on either side: it proves no reboot.
  { origin: { ...MACHINE, bootId: TIMED }, host: MACHINE, scope: "unknown" },
  { origin: { ...MACHINE, bootId: OTHER_VARIANT }, host: MACHINE, scope: "unknown" },
  { origin: { ...MACHINE, bootId: EARLIER }, host: { ...MACHINE, bootId: TIMED }, scope: "unknown" },
  // It is still a boot some platform named: the same one on both sides is one boot.
  { origin: { ...MACHINE, bootId: TIMED }, host: { ...MACHINE, bootId: TIMED }, scope: "same" },
] as const)("launches recorded at $origin are $scope to a translator at $host", (given) => {
  expect(originScopeOf(given.origin, given.host)).toBe(given.scope);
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

test.each(NO_BOOTS)(
  "a boot given %s is no boot's identity: on neither side is it another boot, and two of it are not one boot",
  (_how, text) => {
    const unsaid = { ...MACHINE, bootId: text };
    // Not a boot that differs from this one: nothing says the machine rebooted, so nothing is called gone or swept.
    expect(originScopeOf(unsaid, MACHINE)).toBe("unknown");
    expect(originScopeOf(MACHINE, unsaid)).toBe("unknown");
    expect(isRecordedHere(originScopeOf(unsaid, MACHINE))).toBe(false);
    // Nor the same boot as itself: no process is matched, or signalled, on the word of text that names no boot.
    expect(originScopeOf(unsaid, unsaid)).toBe("unknown");
    expect(originScopeOf({ ...MAC, bootId: text }, { ...MAC, bootId: text })).toBe("unknown");
  },
);

test.each([
  "pid:[1]",
  "linux",
  "linux::pid:[4026531836]",
  "linux:uninitialized:pid:[4026531836]",
  "linux:0123456789ABCDEF0123456789ABCDEF:pid:[4026531836]",
  "linux:0123456789abcdef0123456789abcdef:mnt:[4026531841]",
  "linux:0123456789abcdef0123456789abcdef:",
  "linux:0123456789abcdef0123456789abcdef:pid:[4026531836] ",
  "darwin:0123456789abcdef0123456789abcdef:pid:[4026531836]",
  // Named after a machine id that was never set, or a pid namespace of no number: every such machine has the name.
  "linux:00000000000000000000000000000000:pid:[4026531836]",
  "linux:ffffffffffffffffffffffffffffffff:pid:[4026531836]",
  "linux:0123456789abcdef0123456789abcdef:pid:[0]",
])("a pid space named '%s' names no machine: another boot in it is not a proven reboot", (pidDomain) => {
  const host = { pidDomain, bootId: BOOT };
  expect(originScopeOf({ pidDomain, bootId: EARLIER }, host)).toBe("unknown");
  // The boot itself is the proof on the same boot, whatever the pid space is called.
  expect(originScopeOf(host, host)).toBe("same");
});

test.each([
  { scope: "same", is: true },
  { scope: "rebooted", is: true },
  // Not proven to be this machine's: it is kept though it records nothing, for whoever holds it elsewhere.
  { scope: "unknown", is: false },
] as const)("a folder whose launches are $scope to this host is this machine's to remove: $is", (given) => {
  expect(isRecordedHere(given.scope)).toBe(given.is);
});
