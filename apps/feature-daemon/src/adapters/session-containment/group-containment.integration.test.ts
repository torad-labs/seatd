import { setDefaultTimeout } from "bun:test";
import { groupContainmentContract } from "#features/groups/group-containment.contract.ts";
import { sessionGroupWorld } from "./_session-reading-worlds.ts";

/*
 * Session containment's GroupContainment passes the group suite (.dev/plans/macos-support, milestone 10) over real
 * processes on this host: a group is read by its variable and refuses every cap.
 */

const SESSION_TIMEOUT_MS = 30_000;

setDefaultTimeout(SESSION_TIMEOUT_MS);

groupContainmentContract(
  "session containment, by its variable over this host's processes",
  sessionGroupWorld,
);
