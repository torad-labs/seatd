import { expect, test } from "bun:test";
import { buildIsolatedEphemeralEnv } from "./seat-isolation-env.policy.ts";

const settings = { containmentVariables: ["PLACEMENT"], denylist: ["BLOCK_*"] };
test("a disposable home, no identity or implicit exports", () => {
  const env = buildIsolatedEphemeralEnv("/work", {
    ...settings,
    env: Object.fromEntries([["COLOR", "green"]]),
  });
  expect(env.HOME).toBe("/work/home");
  expect(env.COLOR).toBe("green");
  expect(env.SEATD_SEAT_TOKEN).toBeUndefined();
  expect(env.SSH_AUTH_SOCK).toBeUndefined();
  expect(env.XDG_RUNTIME_DIR).toBeUndefined();
  for (const key of [
    "BLOCK_X",
    "PLACEMENT",
    "PATH",
    "HOME",
    "TMP",
    "XDG_DATA_HOME",
    "DBUS_SESSION_BUS_ADDRESS",
    "SEATD_ROOT",
    "TORAD_SEAT",
    "SSH_AUTH_SOCK",
    "LD_PRELOAD",
    "OPENSHELL_GATEWAY",
    "a=b",
  ]) {
    expect(() => buildIsolatedEphemeralEnv("/work", { ...settings, env: { [key]: "bad" } })).toThrow();
  }
});
