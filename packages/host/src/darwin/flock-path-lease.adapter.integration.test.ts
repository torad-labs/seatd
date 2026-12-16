import { describe, expect, test } from "../_darwin-tests.ts";
import { testsOn } from "../_platform-tests.ts";
import { pathLeaseContract } from "../path-lease.contract.ts";
import type { HeldPathLease, PathLeaseRefused } from "../path-lease.port.ts";
import { pathLeaseWorld } from "../posix/_path-lease-world.ts";
import { hasFileAt, run, testFolder } from "../posix/_socket-files.ts";
import type { Result } from "../result.ts";
import { createFlockPathLease } from "./flock-path-lease.adapter.ts";

/*
 * macOS's path lease over a lock file, against real processes and real lock files. Each case is test.serial for the
 * reason the suite gives: a child holds this process's descriptors from its spawn to its exec.
 */

testsOn("darwin", () => {
  pathLeaseContract("macOS, over a lock file", () => pathLeaseWorld({ platform: "darwin", prefix: "" }));
});

function reasonOf(acquired: Result<HeldPathLease, PathLeaseRefused>): PathLeaseRefused["reason"] | "taken" {
  if (acquired.ok) {
    return "taken";
  }
  return acquired.error.reason;
}

describe("the lock-file path lease: the lock file", () => {
  test.serial(
    "the lock file is beside the path, stays when the lease is given back, and goes when it is retired",
    async () => {
      const folder = testFolder("path-lease-files");
      try {
        const path = await folder.path("kept");
        await run(["mkdir", "--", path]);
        await Bun.write(`${path}/record`, "kept");
        const lease = createFlockPathLease();
        const begun = lease.begin(path);
        expect(begun.ok, JSON.stringify(begun)).toBe(true);
        expect(await hasFileAt(`${path}.lock`)).toBe(true);
        if (begun.ok) {
          begun.value.release();
        }
        expect(await hasFileAt(`${path}.lock`)).toBe(true);
        // Removing what is at the path does not remove the lease: the lock is not inside it.
        await run(["rm", "-rf", "--", path]);
        const taken = lease.take(path);
        expect(taken.ok, JSON.stringify(taken)).toBe(true);
        if (taken.ok) {
          taken.value.retire();
        }
        expect(await hasFileAt(`${path}.lock`)).toBe(false);
      } finally {
        await folder.remove();
      }
    },
  );

  test.serial("a path nobody began is absent, and taking it makes no lock file", async () => {
    const folder = testFolder("path-lease-absent");
    try {
      const path = await folder.path("never");
      expect(reasonOf(createFlockPathLease().take(path))).toBe("absent");
      expect(await hasFileAt(`${path}.lock`)).toBe(false);
    } finally {
      await folder.remove();
    }
  });

  test.serial("a link parked at the lock file's name is never followed", async () => {
    const folder = testFolder("path-lease-link");
    try {
      const path = await folder.path("linked");
      const elsewhere = await folder.path("elsewhere");
      await Bun.write(elsewhere, "");
      await run(["ln", "-s", "--", elsewhere, `${path}.lock`]);
      expect(reasonOf(createFlockPathLease().take(path))).toBe("unreadable");
    } finally {
      await folder.remove();
    }
  });
});
