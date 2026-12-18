import { expect, test } from "bun:test";
import { isolated, newRoot } from "./_attach-run-fixtures.ts";
import { changes, commit } from "./_fleet-changes.ts";
import { reportedTask } from "./_fleet-review.ts";

/** What `seatd fleet changes` prints for a person: each reported commit under its own line of file and line counts. */

test(
  "a commit's own totals are printed under the commit, beside the heading's totals for them all",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    const hash = await commit(`${root}/repo`, "one line\n");

    const lines = await changes(root, [reportedTask(hash)], "--repo", "repo");

    expect(lines).toContain(`commit ${hash}`);
    expect(lines).toContain("  1 files  +1 -0");
  }),
);
