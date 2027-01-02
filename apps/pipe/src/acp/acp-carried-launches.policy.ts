import { namedBy } from "./acp-carried-names.policy.ts";
import {
  bootIdOf,
  type FolderOrigin,
  isLinuxBootId,
  isMachinePidDomain,
} from "./acp-carried-records.policy.ts";

import type { RecordScope } from "./acp-command-stop.policy.ts";

/*
 * Whether the host a launch is asked about on is the one it was recorded on. Nothing here does I/O.
 *
 * What is read has three states, and they are never folded: known to be so, known not to be so, and not known. A
 * boot's identity that is none is not known: it is not taken for a value, nor for nothing having been said.
 */

/** What a command verified to have exited is said to be when nobody said how it ended. */
const GONE_SUMMARY = "No longer running; its outcome was not reported.";

/**
 * How the host a translator runs on stands to the one a folder's launches were recorded on. `same` is the same pid
 * space on the same boot, both positively known: a boot's identity is made anew at each boot, so no two machines
 * share one. `rebooted` is another boot of this very machine, which no process of the folder's outlived: the same
 * pid space, and one whose name says which machine it is of. `unknown` is everything else: two unknowns that happen
 * to be equal, and another boot in a pid space that names no machine, where the folder may as well be another
 * machine's (a root that is shared, or was moved) with its commands running there.
 *
 * A boot is known only by an identity a platform writes (`bootIdOf`), on the record's side and the host's alike:
 * text that is none, empty, cut short or a placeholder among it, is not another boot, is not the same boot either,
 * and proves no reboot. A reboot is proven between two boots Linux's kernel made (`isLinuxBootId`), in a pid space
 * named after a machine a system set (`isMachinePidDomain`), since Linux's is the pid space that names its machine:
 * one named after a placeholder names none, as every Mac's names none.
 */
function originScopeOf(origin: FolderOrigin, host: FolderOrigin): RecordScope {
  const recorded = bootIdOf(origin.bootId);
  const here = bootIdOf(host.bootId);
  const space = namedBy(origin.pidDomain);
  if (
    space === undefined ||
    space !== namedBy(host.pidDomain) ||
    recorded === undefined ||
    here === undefined
  ) {
    return "unknown";
  }
  if (recorded === here) {
    return "same";
  }
  if (isMachinePidDomain(space) && isLinuxBootId(recorded) && isLinuxBootId(here)) {
    return "rebooted";
  }
  return "unknown";
}

export { GONE_SUMMARY, originScopeOf };
