import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderOwner } from "./acp-carried-records.policy.ts";

/*
 * The folders the carried-launch tests reason about: one another translator made on this host, the launch it
 * recorded, and the launchers its session and another ran under. A launcher here is a pid and a start as one says
 * them; whether the host answers for it is asked where a translator starts (`provenanceOf`).
 */

const EPOCH_DIGITS = 32;
const OTHER_EPOCH = "1".repeat(EPOCH_DIGITS);
const PID = 4242;
const START = "48211937";
const HERE = { pidDomain: "pid:[1]", bootId: "boot-1" };
/** The launcher that ran the folder's session, and another one. */
const LAUNCHER = { pid: 3131, start: "48200000" };
const OTHER_LAUNCHER = { pid: 3131, start: "48200001" };

/** A translator started with nothing said of the sessions before it. */
const NO_ONE: AskedSession = { resumeId: undefined, succeeds: undefined, launcher: undefined };

function owner(over: Partial<FolderOwner> = {}): FolderOwner {
  return {
    generation: `${OTHER_EPOCH}.1`,
    origin: HERE,
    session: { id: "session-a", launcher: LAUNCHER },
    ...over,
  };
}

export { HERE, LAUNCHER, NO_ONE, OTHER_LAUNCHER, owner, PID, START };
