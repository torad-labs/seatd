import { describe, expect, test } from "bun:test";
import { ROOT_REFUSED_EXIT } from "#features/daemon/daemon.types.ts";
import { refusedExitOf } from "./root-lease.ts";

describe("the code a refused start exits with", () => {
  const unmanaged = { isManaged: false };
  const managed = { isManaged: true };
  test("a held lease or an indeterminate failure lets the manager retry", () => {
    for (const [reason, platform] of [
      ["held", "linux"],
      ["held", "darwin"],
      ["tooLong", "linux"],
      ["unreadable", "darwin"],
    ] as const) {
      expect(
        refusedExitOf({ reason, detail: "" }, { platform, service: managed }),
        `${reason} on ${platform}`,
      ).toBe(1);
    }
  });

  test("a foreign socket prevents restart, using success only under launchd", () => {
    for (const [reason, platform, service, code] of [
      ["livePeer", "linux", unmanaged, ROOT_REFUSED_EXIT],
      ["livePeer", "linux", managed, ROOT_REFUSED_EXIT],
      ["foreignOwner", "darwin", unmanaged, ROOT_REFUSED_EXIT],
      ["notASocket", "darwin", managed, 0],
      ["livePeer", "darwin", managed, 0],
    ] as const) {
      const context = `${reason} on ${platform}, managed=${service.isManaged}`;
      expect(refusedExitOf({ reason, detail: "" }, { platform, service }), context).toBe(code);
    }
  });
});
