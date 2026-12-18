import { afterAll, expect, test } from "bun:test";
import { readdirSync, rmSync } from "node:fs";
import { buildScript, pictureOf } from "./_install-tree.ts";
import { A_OPENS, B_OPENS, cleanUpSwaps, NAMES, preparedSwap } from "./_prepared-swap.ts";
import { completeSwap } from "./build-swap.adapter.ts";
import { JOURNAL_FILE } from "./swap-steps.adapter.ts";

/*
 * A swap whose placing fails after a daemon of the new build has started, and so moved the database past the old
 * build while the old one was being put back: the old build no longer opens the database, so the folder must not be
 * left holding it. The new build is placed again, whole as far as it was, and the journal stays for the next run.
 */

afterAll(cleanUpSwaps);

test("a failed swap whose database moved on while the old build went back leaves the new build in place and the journal kept", async () => {
  const { folder, staging, swap } = preparedSwap();
  const last = NAMES.at(-1) ?? "";
  // Placing the last name fails, after every name before it was placed.
  rmSync(`${staging}/next/${last}`);
  // The database is read twice: before the old build goes back, where it still opens it, and after, where it does not.
  const readings = [A_OPENS, B_OPENS];

  const done = await completeSwap(swap, () =>
    Promise.resolve({ state: { kind: "at", schema: readings.shift() ?? B_OPENS }, path: "seatd.db" }),
  );

  expect(done).toMatchObject({
    ok: false,
    error: {
      code: "INSTALL_INTERRUPTED",
      reason: expect.stringContaining("has moved the database past the old one"),
    },
  });
  const after = pictureOf(folder);
  expect(after["/seatd"]).toBe(`file 755: ${buildScript("2.0.0")}`);
  expect(after["/libseatd_screen.so"]).toBe("file 644: library B");
  expect(readdirSync(folder)).toContain(JOURNAL_FILE);
});
