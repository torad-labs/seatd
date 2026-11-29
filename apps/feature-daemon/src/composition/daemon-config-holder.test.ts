import { describe, expect, test } from "bun:test";
import { type EnvEntry, load, loadManaged, loadOnHost, refusalOf } from "./_daemon-config-rig.ts";

/*
 * Where the seats' terminals live (20-terminal-holder.md section 6.5): in the terminal holder unless
 * `SEATD_TERMINAL_HOLDER` is `off`, and whether the daemon may start a holder itself, which it never
 * does when a service manager runs it (section 3).
 */

const HOME: EnvEntry = ["HOME", "/h"];

describe("SEATD_TERMINAL_HOLDER", () => {
  test("the seats run in the terminal holder unless the setting turns it off", () => {
    expect(load().terminalHolder).toBe("on");
    expect(load(HOME, ["SEATD_TERMINAL_HOLDER", "on"]).terminalHolder).toBe("on");
    expect(load(HOME, ["SEATD_TERMINAL_HOLDER", "off"]).terminalHolder).toBe("off");
    expect(load(HOME, ["SEATD_TERMINAL_HOLDER", " off "]).terminalHolder).toBe("off");
    expect(load(HOME, ["SEATD_TERMINAL_HOLDER", ""]).terminalHolder).toBe("on");
  });

  test("any other value stops the daemon, naming the setting and what it got", () => {
    expect(refusalOf(HOME, ["SEATD_TERMINAL_HOLDER", "yes"])).toBe(
      "SEATD_TERMINAL_HOLDER must be on or off (got 'yes')",
    );
    expect(refusalOf(HOME, ["SEATD_TERMINAL_HOLDER", "OFF"])).toBe(
      "SEATD_TERMINAL_HOLDER must be on or off (got 'OFF')",
    );
  });
});

describe("a daemon a service manager runs", () => {
  test("is managed as the host's platform says, and no seat's caller hands it the manager's variables", () => {
    expect(load().isManaged).toBe(false);
    const systemd = { isManaged: true, ownVariables: ["MANAGER_SOCKET", "MANAGER_RUN"] };
    const config = loadManaged(systemd, HOME);
    expect(config.isManaged).toBe(true);
    expect(config.managerVariables).toEqual(systemd.ownVariables);
    expect(config.seatLimits.envDenylist).toEqual(["LD_*", "DYLD_*", "BASH_FUNC_*", ...systemd.ownVariables]);
  });
});

/** The longest socket path each platform binds, and what each leaves a seat's name under the fleet's default root. */
const LINUX_SOCKET_PATH_BYTES = 107;
const DARWIN_SOCKET_PATH_BYTES = 103;
const LINUX_LONGEST_NAME_BYTES = 64;
const DARWIN_LONGEST_NAME_BYTES = 59;
/** A home so long its default root leaves a seat's name 40 bytes on Linux. */
const LONG_HOME_NAME_BYTES = 30;
const LONG_HOME = `/home/${"h".repeat(LONG_HOME_NAME_BYTES)}`;
const LONG_HOME_LONGEST_NAME_BYTES = 40;

describe("the longest name a new seat may have", () => {
  test("is what the host's socket path limit leaves its inbox socket under the root, and never past 64", () => {
    expect(loadOnHost(LINUX_SOCKET_PATH_BYTES, ["HOME", "/home/tester"]).seatLimits.nameMaxBytes).toBe(
      LINUX_LONGEST_NAME_BYTES,
    );
    expect(loadOnHost(DARWIN_SOCKET_PATH_BYTES, ["HOME", "/Users/tester"]).seatLimits.nameMaxBytes).toBe(
      DARWIN_LONGEST_NAME_BYTES,
    );
    expect(loadOnHost(LINUX_SOCKET_PATH_BYTES, ["HOME", LONG_HOME]).seatLimits.nameMaxBytes).toBe(
      LONG_HOME_LONGEST_NAME_BYTES,
    );
    expect(loadOnHost(LINUX_SOCKET_PATH_BYTES, ["HOME", "/h"]).seatLimits.nameMaxBytes).toBe(
      LINUX_LONGEST_NAME_BYTES,
    );
    expect(load(HOME).seatLimits.nameMaxBytes).toBeUndefined();
  });
});
