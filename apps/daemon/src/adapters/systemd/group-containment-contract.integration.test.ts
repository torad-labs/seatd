import { describe, setDefaultTimeout } from "@seatd/host/_linux-tests";
import { groupContainmentContract } from "#features/groups/group-containment.contract.ts";
import { scopeUsageContract } from "#features/usage/scope-usage.contract.ts";
import { realGroupWorld, realUsageWorld } from "./_containment-worlds.ts";
import { canStartRealScopes } from "./_seat-scopes-host.ts";

/*
 * systemd's group slices and cgroup usage pass the containment suites (.dev/plans/macos-support, milestone 04) over
 * real user scopes, where a user manager answers; the stand-in tests beside them hold what needs none.
 */

/** A real scope's start and stop each take a moment on a loaded host. */
const REAL_SCOPE_TIMEOUT_MS = 60_000;

setDefaultTimeout(REAL_SCOPE_TIMEOUT_MS);

describe.skipIf(!canStartRealScopes())("real scopes", () => {
  groupContainmentContract("systemd's user slices", realGroupWorld);
  scopeUsageContract("the scopes' cgroup files", realUsageWorld);
});
