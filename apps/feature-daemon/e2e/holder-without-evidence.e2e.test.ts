import { expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { SEATED_PLATFORMS } from "@seatd/host/host-platform";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { holderActivityRig, statusWhen, unwrap } from "./_holder-activity-rig.ts";

/*
 * A daemon over a real holder that was given no terminal evidence, as a holder on macOS is (.dev/plans/macos-support,
 * milestone 06): a shell waiting at its prompt is never read as idle, and its activity says why.
 */

const HOLDER_ENTRY = "apps/terminal-holder/e2e/_holder-without-evidence.ts";
const NO_EVIDENCE = "The connected holder has no terminal-wait-v1 evidence capability.";
const TEST_MS = 30_000;
/** Long enough apart that a second look reads a later sample of the same quiet shell. */
const LOOK_AGAIN_MS = 1500;

/**
 * Quiet past the daemon's recent-output window, which reads a seat working while its prompt was just drawn, and
 * saying the holder has no evidence: the reading a holder with none gives a shell waiting at its prompt.
 */
function isQuietWithoutEvidence(status: StatusResult): boolean {
  const evidence = status.activity?.evidence;
  return (
    evidence?.state === "unknown" &&
    evidence.cpuDeltaTicks === 0 &&
    evidence.uncertainties.includes(NO_EVIDENCE)
  );
}

testsOn(SEATED_PLATFORMS, () => {
  test(
    "a shell at its prompt behind a holder with no evidence reads unknown once quiet, never idle, and says why",
    async () => {
      const rig = await holderActivityRig({}, { holderEntry: HOLDER_ENTRY });
      try {
        unwrap(
          await rig.host.spawn({ seat: "plain-shell", provider: "/bin/sh", workDir: `${rig.home}/work` }),
        );
        const quiet = await statusWhen(rig, "plain-shell", { accepts: isQuietWithoutEvidence });
        expect(quiet.activity?.evidence).toMatchObject({ state: "unknown", terminalInputCount: 0 });
        await Bun.sleep(LOOK_AGAIN_MS);
        const later = await statusWhen(rig, "plain-shell", {
          accepts: (status: StatusResult) =>
            (status.activity?.evidence?.sampledAt ?? 0) > (quiet.activity?.evidence?.sampledAt ?? 0),
        });
        expect(later.activity?.evidence?.state).toBe("unknown");
        expect(later.activity?.state).not.toBe("idle");
      } finally {
        await rig.close();
      }
    },
    TEST_MS,
  );
});
