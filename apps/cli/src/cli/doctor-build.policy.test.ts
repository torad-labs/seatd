import { expect, test } from "bun:test";
import type { BuildIdentity } from "@seatd/protocol/build-identity";
import { buildCheck, type HeardBuilds } from "./doctor-build.policy.ts";

const RESTART = "systemctl --user restart seatd";
const OWN: BuildIdentity = {
  kind: "built",
  version: "0.2.0",
  commit: "a054e54",
  dirty: false,
  bun: "1.4.5",
  id: "000000000001",
};
const OWN_WORDS = "0.2.0 (a054e54, Bun 1.4.5, build 000000000001)";
const OLD: BuildIdentity = { ...OWN, version: "0.1.1", commit: "74dc550", id: "000000000002" };
const OLD_WORDS = "0.1.1 (74dc550, Bun 1.4.5, build 000000000002)";
const SOURCE: BuildIdentity = { kind: "source", bun: "1.4.5" };

interface Case {
  readonly what: string;
  readonly builds: HeardBuilds | undefined;
  readonly status: string;
  readonly detail: string;
  readonly remediation?: string;
}

const DAEMON_STEP = `restart the daemon so it runs the installed build, which ends no seat while the holder runs: ${RESTART}; if the daemon is the build you meant, the seatd on PATH is the stale one`;
const KEPT = "kept across daemon upgrades by design, which is no fault";

const CASES: readonly Case[] = [
  {
    what: "no hello: the check cannot run",
    builds: undefined,
    status: "skipped",
    detail: "needs the hello",
  },
  {
    what: "the daemon and its holder are this seatd's build",
    builds: { kind: "named", daemon: OWN, holder: OWN },
    status: "ok",
    detail: `the daemon and this seatd are one build, ${OWN_WORDS}`,
  },
  {
    what: "a daemon with no holder is this seatd's build",
    builds: { kind: "named", daemon: OWN, holder: undefined },
    status: "ok",
    detail: `the daemon and this seatd are one build, ${OWN_WORDS}`,
  },
  {
    what: "a daemon a restart missed after an install",
    builds: { kind: "named", daemon: OLD, holder: OLD },
    status: "warn",
    detail: `the daemon is ${OLD_WORDS}, and this seatd is ${OWN_WORDS} (they differ in version, commit)`,
    remediation: DAEMON_STEP,
  },
  {
    what: "a missed daemon restart over a holder kept from before build identities",
    builds: { kind: "named", daemon: OLD, holder: null },
    status: "warn",
    detail: `the daemon is ${OLD_WORDS}, and this seatd is ${OWN_WORDS} (they differ in version, commit); its holder is an older build, which names none, ${KEPT}`,
    remediation: DAEMON_STEP,
  },
  {
    what: "a daemon from before build identities",
    builds: { kind: "older" },
    status: "warn",
    detail: `the daemon is an older build, which names none, and this seatd is ${OWN_WORDS}`,
    remediation: DAEMON_STEP,
  },
  {
    what: "a holder kept from an earlier release is said as kept by design, and is not warned of",
    builds: { kind: "named", daemon: OWN, holder: OLD },
    status: "ok",
    detail: `the daemon and this seatd are one build, ${OWN_WORDS}; its holder is ${OLD_WORDS}, ${KEPT}`,
  },
  {
    what: "a holder from before build identities is said as kept by design, and is not warned of",
    builds: { kind: "named", daemon: OWN, holder: null },
    status: "ok",
    detail: `the daemon and this seatd are one build, ${OWN_WORDS}; its holder is an older build, which names none, ${KEPT}`,
  },
  {
    what: "a daemon run from source: nothing to compare",
    builds: { kind: "named", daemon: SOURCE, holder: SOURCE },
    status: "ok",
    detail: `nothing to compare, as one runs from source: the daemon is from source (Bun 1.4.5), this seatd ${OWN_WORDS}`,
  },
  {
    what: "a daemon that lists builds but could not be asked: skipped with the reason, never taken for an older one",
    builds: { kind: "unasked", reason: "the connection closed" },
    status: "skipped",
    detail: "could not ask the daemon its build: the connection closed",
  },
];

test("doctor warns only about build differences a daemon restart can fix", () => {
  for (const entry of CASES) {
    const found = buildCheck({ own: OWN, builds: entry.builds, restart: RESTART });
    expect(found, entry.what).toMatchObject({ name: "build", status: entry.status, detail: entry.detail });
    expect(found.remediation, entry.what).toBe(entry.remediation);
    expect(found.remediation?.includes("holder restart") ?? false, entry.what).toBe(false);
    expect(found.remediation?.includes("seatd-holder") ?? false, entry.what).toBe(false);
  }
});
