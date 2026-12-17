import { describe, expect, test } from "bun:test";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { seatEnvOf } from "./pipe-seat-env.policy.ts";

const PLAN: PipeSpawnResult = {
  seat: "demo",
  token: "fresh-token",
  argv: ["claude-pipe"],
  env: Object.fromEntries([
    ["SEATD_SEAT", "demo"],
    ["SEATD_SEAT_TOKEN", "fresh-token"],
    ["TORAD_SEAT", "demo"],
    ["TORAD_SEAT_TOKEN", "fresh-token"],
  ]),
  scope: undefined,
};

describe("pipe seat environment", () => {
  test("strips current and legacy seatd authority variables while keeping ordinary caller env and applying plan env", () => {
    const callerEnv = Object.fromEntries([
      ["HOME", "/tmp/example-home"],
      ["CUSTOM_FLAG", "yes"],
      ["SEATD_ROOT", "/tmp/outer"],
      ["SEATD_SEAT_TOKEN", "outer-token"],
      ["TORAD_SEAT", "outer-seat"],
      ["TORAD_SEAT_TOKEN", "outer-seat-token"],
      ["TORAD_SEAT_MODEL", "outer-model"],
      ["TORAD_ATTACH_TOKEN", "outer-attach-token"],
      ["TORAD_ATTACH_PREFIX", "^B"],
      ["TORAD_FLEET_ROOT", "/tmp/fleet"],
      ["TORAD_SEATD_ROOT", "/tmp/legacy-root"],
      ["TORAD_SEAT_MEMORY_MAX", "2G"],
    ]);

    expect(seatEnvOf(callerEnv, PLAN)).toEqual(
      Object.fromEntries([
        ["HOME", "/tmp/example-home"],
        ["CUSTOM_FLAG", "yes"],
        ["SEATD_SEAT", "demo"],
        ["SEATD_SEAT_TOKEN", "fresh-token"],
        ["TORAD_SEAT", "demo"],
        ["TORAD_SEAT_TOKEN", "fresh-token"],
      ]),
    );
  });

  test("withholds the attach client's settings and every former seat and attach name, and keeps the role token's former name", () => {
    const callerEnv = Object.fromEntries([
      ["SEATD_ATTACH_PREFIX", "^A"],
      ["TORAD_ATTACH_PREFIX", "^B"],
      ["SEATD_ATTACH_SIZE_FILE", "/tmp/size"],
      ["TORAD_ATTACH_SIZE_FILE", "/tmp/legacy-size"],
      ["TORAD_ATTACH_X", "a name seatd never defined"],
      ["TORAD_SEATS_X", "a name seatd never defined"],
      ["TORAD_ROLE_TOKEN", "a program in the seat may read it"],
      ["TORAD_RUN", "1"],
    ]);
    const kept = Object.fromEntries([
      ["TORAD_ROLE_TOKEN", "a program in the seat may read it"],
      ["TORAD_RUN", "1"],
    ]);
    expect(seatEnvOf(callerEnv, PLAN)).toEqual({ ...kept, ...PLAN.env });
  });
});
