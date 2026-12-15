import { expect, test } from "bun:test";
import { isRecordedHere, originScopeOf } from "./acp-carried-launches.policy.ts";

/*
 * Whether a folder's launches were recorded on the machine that reads them, which is asked before anything is
 * concluded from them. A pid and a start name a process in one pid space on one boot; a boot that is over ended every
 * process of its machine, and of no other. So another boot is a reboot only where the records say which machine
 * they are of. A wrong row here calls a command that runs on another machine gone, and gives its records up.
 */

/** A Linux machine's pid space, named after the machine's own id; another machine's; and every Mac's. */
const MACHINE = { pidDomain: "linux:0123456789abcdef0123456789abcdef:pid:[4026531836]", bootId: "boot-1" };
const OTHER_MACHINE = {
  pidDomain: "linux:fedcba9876543210fedcba9876543210:pid:[4026531836]",
  bootId: "boot-1",
};
const MAC = { pidDomain: "darwin", bootId: "boot-1" };

test.each([
  { origin: MACHINE, host: MACHINE, scope: "same" },
  { origin: MAC, host: MAC, scope: "same" },
  // Another boot is a reboot only where the pid space says which machine it is of.
  { origin: { ...MACHINE, bootId: "boot-0" }, host: MACHINE, scope: "rebooted" },
  // Every Mac's pid space has one name: another boot may be another Mac's, with its commands running there.
  { origin: { ...MAC, bootId: "boot-0" }, host: MAC, scope: "unknown" },
  // Foreign: another machine's, on any boot.
  { origin: { ...OTHER_MACHINE, bootId: "boot-0" }, host: MACHINE, scope: "unknown" },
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
] as const)("launches recorded at $origin are $scope to a translator at $host", (given) => {
  expect(originScopeOf(given.origin, given.host)).toBe(given.scope);
});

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
])("a pid space named '%s' names no machine: another boot in it is not a proven reboot", (pidDomain) => {
  const host = { pidDomain, bootId: "boot-1" };
  expect(originScopeOf({ pidDomain, bootId: "boot-0" }, host)).toBe("unknown");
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
