import { describe, expect, test } from "bun:test";
import type { DoctorCheck } from "../cli/doctor.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { doctorBlock, versionBlock } from "./setup-view.policy.ts";

const WIDE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const ASCII: Look = { ...WIDE, isAscii: true };
const PROTOCOL = 1;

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
  test("marks each check, says under a cross what to do next, and ends with one verdict counting the failures", () => {
    expect(doctorBlock(failing, WIDE).map(plainText)).toEqual([
      "✗ socket        no socket at /r/seatd.sock",
      "    → start the daemon, or pass --root the folder it runs in",
      "✓ token         /r/host.token",
      "○ hello         needs the socket",
      "○ capabilities  needs the hello",
      "✗ 1 of 4 checks failed",
    ]);
  });

  test("all green says so, in ASCII where the look asks", () => {
    const passing: DoctorCheck[] = [{ name: "socket", status: "ok", detail: "/r/seatd.sock" }];
    expect(doctorBlock(passing, ASCII).map(plainText)).toEqual([
      "+ socket  /r/seatd.sock",
      "+ all 1 checks passed",
    ]);
  });

  test("a warning passes, says what to do under it, and the verdict counts it", () => {
    const warned: DoctorCheck[] = [
      { name: "socket", status: "ok", detail: "/r/seatd.sock" },
      {
        name: "holder",
        status: "warn",
        detail: "no holder at /r/holder.sock",
        remediation: "start seatd-holder",
      },
    ];
    expect(doctorBlock(warned, WIDE).map(plainText)).toEqual([
      "✓ socket  /r/seatd.sock",
      "! holder  no holder at /r/holder.sock",
      "    → start seatd-holder",
      "✓ all 2 checks passed, 1 with a warning",
    ]);
  });
});

describe("version", () => {
  test("names this build, and the daemon's protocol and how many capabilities it offers", () => {
    const daemon = { reachable: true, protocolVersion: PROTOCOL, capabilities: ["a", "b", "c"] } as const;
    expect(versionBlock({ version: "0.1.0", daemon, look: WIDE }).map(plainText)).toEqual([
      "seatd 0.1.0",
      "  daemon  reachable · protocol 1 · 3 capabilities",
    ]);
  });

  test("still names this build when the daemon does not answer, and says why", () => {
    const daemon = { reachable: false, reason: "no socket" } as const;
    expect(versionBlock({ version: "0.1.0", daemon, look: WIDE }).map(plainText)).toEqual([
      "seatd 0.1.0",
      "  daemon  unreachable: no socket",
    ]);
  });
});
