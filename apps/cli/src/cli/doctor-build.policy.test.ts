import { describe, expect, test } from "bun:test";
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
  /** The parts the next step must say, or none when the check gives no step. */
  readonly steps: readonly string[];
}

const DAEMON_STEP = `restart the daemon so it runs the installed build, which ends no seat while the holder runs: ${RESTART}`;
const HOLDER_STEP = "the holder keeps its build until it restarts, on purpose";

const CASES: readonly Case[] = [
  {
    what: "no hello: the check cannot run",
    builds: undefined,
    status: "skipped",
    detail: "needs the hello",
    steps: [],
  },
  {
    what: "the daemon and its holder are this seatd's build",
    builds: { daemon: OWN, holder: OWN },
    status: "ok",
    detail: `the daemon and this seatd are one build, ${OWN_WORDS}`,
    steps: [],
  },
  {
    what: "a daemon with no holder is this seatd's build",
    builds: { daemon: OWN, holder: undefined },
    status: "ok",
    detail: `the daemon and this seatd are one build, ${OWN_WORDS}`,
    steps: [],
  },
  {
    what: "a daemon a restart missed after an install",
    builds: { daemon: OLD, holder: OLD },
    status: "warn",
    detail: `the daemon is ${OLD_WORDS}, and this seatd is ${OWN_WORDS} (they differ in version, commit)`,
    steps: [DAEMON_STEP],
  },
  {
    what: "a daemon from before build identities",
    builds: { daemon: undefined, holder: undefined },
    status: "warn",
    detail: `the daemon is an older build, which names none, and this seatd is ${OWN_WORDS}`,
    steps: [DAEMON_STEP],
  },
  {
    what: "a holder kept from an earlier release, as it is on purpose",
    builds: { daemon: OWN, holder: OLD },
    status: "warn",
    detail: `the daemon and this seatd are one build, ${OWN_WORDS}; its holder is ${OLD_WORDS}`,
    steps: [HOLDER_STEP, "restarting it ends every terminal seat it holds"],
  },
  {
    what: "a holder from before build identities",
    builds: { daemon: OWN, holder: null },
    status: "warn",
    detail: `the daemon and this seatd are one build, ${OWN_WORDS}; its holder is an older build, which names none`,
    steps: [HOLDER_STEP],
  },
  {
    what: "a daemon run from source: nothing to compare",
    builds: { daemon: SOURCE, holder: SOURCE },
    status: "ok",
    detail: `nothing to compare, as one runs from source: the daemon is from source (Bun 1.4.5), this seatd ${OWN_WORDS}`,
    steps: [],
  },
];

describe("the build check names a mixed pair and never fails doctor", () => {
  for (const entry of CASES) {
    test(`${entry.what}`, () => {
      const found = buildCheck({ own: OWN, builds: entry.builds, restart: RESTART });

      expect(found).toMatchObject({ name: "build", status: entry.status, detail: entry.detail });
      expect(found.remediation === undefined).toBe(entry.steps.length === 0);
      for (const step of entry.steps) {
        expect(found.remediation).toContain(step);
      }
    });
  }

  test("a daemon and a holder both of other builds give both next steps", () => {
    const found = buildCheck({ own: OWN, builds: { daemon: OLD, holder: null }, restart: RESTART });

    expect(found.status).toBe("warn");
    expect(found.remediation).toContain(DAEMON_STEP);
    expect(found.remediation).toContain(HOLDER_STEP);
  });
});
