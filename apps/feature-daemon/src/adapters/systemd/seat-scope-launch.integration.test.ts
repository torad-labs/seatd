import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { newScopes, prepared, scopeNamed, seatNamed } from "./_seat-scopes-fixtures.ts";
import { scratchFolders } from "./_seat-scopes-host.ts";

/*
 * What a systemd scope's launch sets beside its wrapper, and what the adapter states of itself: the variables a seat's
 * systemd-run reaches the user's manager by, the capabilities, and how an operator stops a survivor. No systemd runs:
 * the programs it finds are stand-ins.
 */

/** The swap cap's name, which the secret scan reads as a key. */
const SWAP_MAX_CAP = "memorySwapMax";

const scratch = scratchFolders();
let toolsFolder = "";
beforeAll(async () => {
  toolsFolder = await scratch.folderWith(["systemd-run", "true"], ["systemctl", "true"], ["choom", "true"]);
});
afterAll(scratch.removeAll);

describe("systemd seat scopes: what a launch sets", () => {
  const runtimeDir = "/run/user/1000";
  const busAddress = "unix:path=/run/user/1000/bus";
  const rows = [
    {
      name: "both of the daemon's ways to the user's systemd, when it has both",
      userBus: { xdgRuntimeDir: runtimeDir, dbusSessionBusAddress: busAddress },
      expected: Object.fromEntries([
        ["XDG_RUNTIME_DIR", runtimeDir],
        ["DBUS_SESSION_BUS_ADDRESS", busAddress],
      ]),
    },
    {
      name: "the runtime dir alone, so the seat's systemd-run finds the daemon's manager there and no bus is set",
      userBus: { xdgRuntimeDir: runtimeDir, dbusSessionBusAddress: undefined },
      expected: Object.fromEntries([["XDG_RUNTIME_DIR", runtimeDir]]),
    },
    {
      name: "the bus address alone, and no runtime dir",
      userBus: { xdgRuntimeDir: undefined, dbusSessionBusAddress: busAddress },
      expected: Object.fromEntries([["DBUS_SESSION_BUS_ADDRESS", busAddress]]),
    },
  ];
  test.each(rows)("a launch sets $name", ({ userBus, expected }) => {
    const { scopes } = newScopes({ binaryDirectories: [toolsFolder], userBus });
    expect(prepared(scopes, seatNamed("eli")).env).toEqual(expected);
  });

  test("names both variables as its own, so no caller's value of either reaches a capped seat", () => {
    const { scopes } = newScopes({ binaryDirectories: [toolsFolder] });
    expect(scopes.variables).toEqual(["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]);
  });

  test("holds every cap, caps groups, keeps every process in its scope and accounts its use", () => {
    const { scopes } = newScopes({ binaryDirectories: [toolsFolder] });
    expect(scopes.capabilities).toEqual({
      enforcedCaps: [
        "memoryHigh",
        "memoryMax",
        "cpuQuota",
        "tasksMax",
        "cpuWeight",
        "ioWeight",
        SWAP_MAX_CAP,
      ],
      hasGroupCaps: true,
      canLeave: false,
      usage: "accounted",
    });
  });

  test("tells an operator to stop survivors with systemctl", () => {
    const { scopes } = newScopes({ binaryDirectories: [toolsFolder] });
    const survivors = [scopeNamed("seatd-spawn-a-1.scope"), scopeNamed("seatd-spawn-b-2.scope")];
    expect(scopes.reclaimCommandOf(survivors)).toBe(
      "systemctl --user stop seatd-spawn-a-1.scope seatd-spawn-b-2.scope",
    );
  });
});
