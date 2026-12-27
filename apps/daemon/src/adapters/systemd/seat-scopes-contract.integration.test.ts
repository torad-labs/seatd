import { afterAll, beforeAll, describe, setDefaultTimeout } from "@seatd/host/_linux-tests";
import { seatScopesContract } from "#features/seats/seat-scopes.contract.ts";
import { realScopeWorld } from "./_scope-world.ts";
import { canStartRealScopes, scratchFolders } from "./_seat-scopes-host.ts";

/*
 * systemd's SeatScopes passes the containment suite (.dev/plans/macos-support, milestone 04) over real user scopes,
 * where a user manager answers; the stand-in tests beside it hold what needs none.
 */

/** A real scope's start, stop and cap cases each take seconds on a loaded host. */
const REAL_SCOPE_TIMEOUT_MS = 60_000;

setDefaultTimeout(REAL_SCOPE_TIMEOUT_MS);

const scratch = scratchFolders();
let failingTools = "";
beforeAll(async () => {
  failingTools = await scratch.folderWith(["systemd-run", "true"], ["systemctl", "false"]);
});
afterAll(scratch.removeAll);

describe.skipIf(!canStartRealScopes())("real scopes", () => {
  seatScopesContract("systemd's user scopes", () => realScopeWorld(failingTools), "memory-and-tasks");
});
