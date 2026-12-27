import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { richWorld } from "./_rich-cli.ts";
import { pathsOf, rosterWorld } from "./_roster-world.ts";

/*
 * `seatd list` against a real isolated daemon with real seats: each seat is under the repository and the work of the
 * folder it was spawned in. The tree's other cases, against a daemon played by hand, are in
 * cli-roster-grouped.e2e.test.ts.
 */

const TEST_MS = 60_000;

setDefaultTimeout(TEST_MS);

test("a real daemon's seats are grouped by the folders they were spawned in", async () => {
  const real = await richWorld();
  const seats: Record<string, string> = {};
  try {
    const w = await rosterWorld({ dir: real.dir, home: `${real.dir}/home` });
    Object.assign(seats, { ant: w.widgets, ape: w.core, wt: w.worktree, bob: w.gadgets, eel: w.loose });
    for (const [seat, workDir] of Object.entries(seats)) {
      const request = { seat, provider: "sleep", extraArgs: ["300"], workDir };
      await real.json(["spawn"], JSON.stringify(request));
    }
    const run = await real.pipe(["list"]);
    expect(run.code).toBe(0);
    expect(pathsOf(run.out)).toEqual({
      ant: ["acme/widgets", "main"],
      ape: ["acme/widgets", "main"],
      wt: ["acme/widgets", "feature/roster-tree"],
      bob: ["acme/gadgets", "develop"],
      eel: ["no repo", "none"],
    });
    expect(run.out.split("\n")[0]).toStartWith("5 seats: ");
  } finally {
    for (const seat of Object.keys(seats)) {
      await real.pipe(["stop", seat]);
    }
    await real.close();
  }
});
