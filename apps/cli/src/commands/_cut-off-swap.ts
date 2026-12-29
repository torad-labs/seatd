import { DATABASE_SCHEMA } from "@seatd/protocol/database-schema";
import { APPLETS, buildScript, makeInstalled } from "../adapters/host-files/_install-tree.ts";
import { prepareSwap } from "../adapters/host-files/build-swap.adapter.ts";
import { openStaging } from "../adapters/host-files/install-folder.adapter.ts";
import { moveJournal, placeName } from "../adapters/host-files/swap-steps.adapter.ts";
import { NEWER, OLD_BUILD, RELEASE_SAYS } from "./_upgrade-world.ts";

/* A swap cut off part way, as a kill or a power cut leaves one in an installed folder, for the next run to settle. */

/**
 * What a run killed part way through its swap leaves in `installed`: the build `to` ready in a private folder, the
 * journal written, and the first `placed` names of it in place. The old build opens `fromOpens`, the new one what a
 * release says.
 */
function cutOffSwap(
  installed: string,
  input: {
    readonly placed: number;
    readonly fromOpens?: number | undefined;
  },
): void {
  const staging = openStaging(installed);
  if (!staging.ok) {
    throw new Error(staging.error.reason);
  }
  makeInstalled(`${staging.value}/next`, {
    executable: buildScript(NEWER, RELEASE_SAYS),
    library: `library ${NEWER}`,
  });
  const swap = prepareSwap({
    folder: installed,
    staging: staging.value,
    ready: { folder: `${staging.value}/next`, names: ["libseatd_screen.so", "seatd", ...APPLETS] },
    action: "upgraded",
    from: OLD_BUILD,
    to: NEWER,
    fromOpens: input.fromOpens ?? DATABASE_SCHEMA,
    toOpens: RELEASE_SAYS.schema,
  });
  if (!swap.ok) {
    throw new Error(swap.error.reason);
  }
  moveJournal(swap.value, "placing");
  for (const entry of swap.value.journal.names.slice(0, input.placed)) {
    placeName(swap.value, entry);
  }
}

export { cutOffSwap };
