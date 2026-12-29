import { describe, expect, test } from "bun:test";
import type { BuildIdentity } from "@seatd/protocol/build-identity";
import type { DoctorCheck } from "../cli/doctor.policy.ts";
import { PLAIN_LOOK } from "../style/_plain-look.ts";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { doctorBlock, versionBlock } from "./setup-view.policy.ts";

const ASCII: Look = { ...PLAIN_LOOK, isAscii: true };
const PROTOCOL = 1;
const BUILT: BuildIdentity = {
  kind: "built",
  version: "0.2.0",
  commit: "a054e54",
  dirty: false,
  bun: "1.4.5",
  id: "000000000001",
};
const BUILT_WORDS = "0.2.0 (a054e54, Bun 1.4.5, build 000000000001)";
const SOURCE: BuildIdentity = { kind: "source", bun: "1.4.5" };

const failing: DoctorCheck[] = [
  {
    name: "socket",
    status: "fail",
    detail: "no socket at /r/seatd.sock",
    remediation: "start the daemon, or pass --root the folder it runs in",
  },
  { name: "token", status: "ok", detail: "/r/host.token" },
  { name: "hello", status: "skipped", detail: "needs the socket" },
  { name: "capabilities", status: "skipped", detail: "needs the hello" },
];

describe("doctor", () => {
  test("only failed checks count against the verdict, with a remedy beside failures and warnings", () => {
    expect(doctorBlock(failing, PLAIN_LOOK).map(plainText)).toEqual([
      "✗ socket        no socket at /r/seatd.sock",
      "    → start the daemon, or pass --root the folder it runs in",
      "✓ token         /r/host.token",
      "○ hello         needs the socket",
      "○ capabilities  needs the hello",
      "✗ 1 of 4 checks failed",
    ]);
    const passing: DoctorCheck[] = [{ name: "socket", status: "ok", detail: "/r/seatd.sock" }];
    expect(doctorBlock(passing, ASCII).map(plainText)).toEqual([
      "+ socket  /r/seatd.sock",
      "+ all 1 checks passed",
    ]);
    const warned: DoctorCheck[] = [
      { name: "socket", status: "ok", detail: "/r/seatd.sock" },
      {
        name: "holder",
        status: "warn",
        detail: "no holder at /r/holder.sock",
        remediation: "start seatd-holder",
      },
    ];
    expect(doctorBlock(warned, PLAIN_LOOK).map(plainText)).toEqual([
      "✓ socket  /r/seatd.sock",
      "! holder  no holder at /r/holder.sock",
      "    → start seatd-holder",
      "✓ all 2 checks passed, 1 with a warning",
    ]);
  });
});

describe("version", () => {
  test("version identifies both running builds, distinguishing a daemon mismatch from a kept holder", () => {
    const daemon = {
      reachable: true,
      protocolVersion: PROTOCOL,
      capabilities: ["a", "b", "c"],
      builds: { kind: "named", daemon: BUILT, holder: BUILT },
    } as const;
    expect(versionBlock({ version: "0.2.0", build: BUILT, daemon, look: PLAIN_LOOK }).map(plainText)).toEqual(
      [
        "seatd 0.2.0",
        `  build         ${BUILT_WORDS}`,
        "  daemon        reachable · protocol 1 · 3 capabilities",
        `  daemon build  ${BUILT_WORDS}`,
        `  holder build  ${BUILT_WORDS}`,
      ],
    );
    const mixed = {
      reachable: true,
      protocolVersion: PROTOCOL,
      capabilities: [],
      builds: {
        kind: "named",
        daemon: { ...BUILT, id: "000000000002", commit: "b1c2d3e", dirty: true },
        holder: null,
      },
    } as const;
    expect(
      versionBlock({ version: "0.2.0", build: BUILT, daemon: mixed, look: PLAIN_LOOK }).map(plainText),
    ).toEqual([
      "seatd 0.2.0",
      `  build         ${BUILT_WORDS}`,
      "  daemon        reachable · protocol 1 · 0 capabilities",
      "  daemon build  0.2.0 (b1c2d3e with uncommitted changes, Bun 1.4.5, build 000000000002) · another build than this seatd",
      "  holder build  an older build, which names none · kept across daemon upgrades by design",
    ]);
  });
});

describe("version, against an older daemon or none", () => {
  test("version names the local build and distinguishes old, disconnected and unreachable daemons", () => {
    const daemon = {
      reachable: true,
      protocolVersion: PROTOCOL,
      capabilities: [],
      builds: { kind: "older" },
    } as const;
    expect(versionBlock({ version: "0.2.0", build: BUILT, daemon, look: PLAIN_LOOK }).map(plainText)).toEqual(
      [
        "seatd 0.2.0",
        `  build         ${BUILT_WORDS}`,
        "  daemon        reachable · protocol 1 · 0 capabilities",
        "  daemon build  an older build, which names none · another build than this seatd",
      ],
    );
    const disconnected = {
      reachable: true,
      protocolVersion: PROTOCOL,
      capabilities: ["builds"],
      builds: { kind: "unasked", reason: "the connection closed" },
    } as const;
    expect(
      versionBlock({ version: "0.2.0", build: BUILT, daemon: disconnected, look: PLAIN_LOOK }).map(plainText),
    ).toEqual([
      "seatd 0.2.0",
      `  build         ${BUILT_WORDS}`,
      "  daemon        reachable · protocol 1 · 1 capabilities",
      "  daemon build  could not ask: the connection closed",
    ]);
    const absent = { reachable: false, reason: "no socket" } as const;
    expect(
      versionBlock({ version: "0.1.0", build: SOURCE, daemon: absent, look: PLAIN_LOOK }).map(plainText),
    ).toEqual(["seatd 0.1.0", "  build   from source (Bun 1.4.5)", "  daemon  unreachable: no socket"]);
  });
});
