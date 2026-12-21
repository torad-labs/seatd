import { describe, expect, test } from "bun:test";
import { ROOT_REFUSED_EXIT } from "#features/daemon/daemon.types.ts";
import { refusedExitOf } from "./root-lease.ts";

describe("the code a refused start exits with", () => {
  const unmanaged = { isManaged: false };
  const managed = { isManaged: true };
  test.each([
    ["held", "linux", managed, 1],
    ["held", "darwin", managed, 1],
    ["livePeer", "linux", unmanaged, ROOT_REFUSED_EXIT],
    ["livePeer", "linux", managed, ROOT_REFUSED_EXIT],
    ["foreignOwner", "darwin", unmanaged, ROOT_REFUSED_EXIT],
    ["notASocket", "darwin", managed, 0],
    ["livePeer", "darwin", managed, 0],
    ["tooLong", "linux", managed, 1],
    ["unreadable", "darwin", managed, 1],
  ] as const)("%s on %s (%o) exits %d", (reason, platform, service, code) => {
    expect(refusedExitOf({ reason, detail: "" }, { platform, service })).toBe(code);
  });
});
