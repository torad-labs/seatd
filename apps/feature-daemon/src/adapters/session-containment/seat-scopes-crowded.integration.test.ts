import { expect, setDefaultTimeout, test } from "bun:test";
import { crowdedFacts } from "@seatd/host/_crowded-facts";
import type { ScopeLaunch, SeatScopes } from "#features/seats/seat-scopes.port.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { endAll, hostFacts, programArgv, type Started, sessionScopesOf, startIn } from "./_session-worlds.ts";

/*
 * Session scopes for a user who runs more processes than any limit a pass over them was ever given (4,096): a stop
 * ends its scope and the survivor scan lists it, as they do for a user with few. The process table is the fake edge
 * (_crowded-facts.ts); the scope's processes and every reading of them are real.
 */

/** More of the user's processes than 4,096, past what a pass over them once refused. */
const CROWD = 5000;
/** A stop waits out its timeout and its rounds on a loaded host. */
const SESSION_TIMEOUT_MS = 30_000;
/** How long the survivor scan may take, as the scan the daemon makes is given. */
const SCAN_TIMEOUT_MS = 5000;

setDefaultTimeout(SESSION_TIMEOUT_MS);

/** Session scopes of a root of this test's own, over the host's facts with a crowd of the user's processes. */
function crowdedScopes(): SeatScopes {
  const root = `/tmp/seatd-session-crowded-${crypto.randomUUID()}`;
  return sessionScopesOf(root, crowdedFacts(hostFacts, { extra: CROWD }));
}

function launchOf(scopes: SeatScopes, raw: string): ScopeLaunch {
  const seat = parseSeatName(raw);
  if (!seat.ok) {
    throw new Error(`bad seat name ${raw}`);
  }
  const launch = scopes.prepare(seat.value, {});
  if (launch === undefined) {
    throw new Error(`no launch for ${raw}`);
  }
  return launch;
}

test("with more processes for the user than 4,096, a survivor scan lists a running scope and a stop ends it", async () => {
  const started: Started = { subprocesses: [], pids: [], scopes: new Set() };
  try {
    const scopes = crowdedScopes();
    const launch = launchOf(scopes, "crowded");
    const program = await startIn(started, { launch, argv: programArgv({ kind: "idle" }) });
    const scan = await scopes.listSurvivors(SCAN_TIMEOUT_MS);
    expect(scan.kind === "known" && scan.scopes.includes(launch.scope)).toBe(true);
    expect(await scopes.stop(launch.scope)).toBe("stopped");
    expect([hostFacts.fact(program.leader).kind, hostFacts.fact(program.child).kind]).not.toContain("known");
  } finally {
    await endAll(started);
  }
});
