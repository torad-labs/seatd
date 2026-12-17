import { describe, expect, test } from "../_linux-tests.ts";
import { testsOn } from "../_platform-tests.ts";
import { pathLeaseContract } from "../path-lease.contract.ts";
import { pathLeaseWorld } from "../posix/_path-lease-world.ts";
import { hasFileAt, run, testFolder } from "../posix/_socket-files.ts";
import { createAbstractPathLease } from "./abstract-path-lease.adapter.ts";

/*
 * Linux's path lease over an abstract name, against real processes. Each case is test.serial for the reason the
 * suite gives: a child holds this process's descriptors from its fork to its exec.
 */

const PREFIX = "seatd-test-path-";

testsOn("linux", () => {
  pathLeaseContract("Linux, over an abstract name", () =>
    pathLeaseWorld({ platform: "linux", prefix: PREFIX }),
  );
});

describe("the abstract-name path lease: the path", () => {
  test.serial("nothing is made at the path or beside it, and what is there is never touched", async () => {
    const folder = testFolder("path-lease-files");
    try {
      const path = await folder.path("kept");
      await run(["mkdir", "--", path]);
      await Bun.write(`${path}/record`, "kept");
      const lease = createAbstractPathLease({ prefix: PREFIX });
      const held = lease.begin(path);
      expect(held.ok, JSON.stringify(held)).toBe(true);
      if (held.ok) {
        held.value.retire();
      }
      expect(await Bun.file(`${path}/record`).text()).toBe("kept");
      expect(await hasFileAt(`${path}.lock`)).toBe(false);
    } finally {
      await folder.remove();
    }
  });

  test.serial("two prefixes over one path are two leases", async () => {
    const folder = testFolder("path-lease-names");
    try {
      const path = await folder.path("named");
      const one = createAbstractPathLease({ prefix: PREFIX }).begin(path);
      const other = createAbstractPathLease({ prefix: `${PREFIX}other-` }).begin(path);
      expect([one.ok, other.ok]).toEqual([true, true]);
      for (const held of [one, other]) {
        if (held.ok) {
          held.value.release();
        }
      }
    } finally {
      await folder.remove();
    }
  });
});
