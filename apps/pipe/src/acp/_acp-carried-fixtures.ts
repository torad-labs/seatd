import type { FolderOwner } from "./acp-carried-records.policy.ts";

/*
 * The folders the carried-launch policy tests reason about (`acp-carried-launches.policy.test.ts`): one another
 * translator made on this host, and the launch it recorded.
 */

const EPOCH_DIGITS = 32;
const OTHER_EPOCH = "1".repeat(EPOCH_DIGITS);
const PID = 4242;
const START = "48211937";
const HERE = { pidDomain: "pid:[1]", bootId: "boot-1" };
const HOST_SESSION = "local_00000000-0000-4000-8000-00000000000a";
const OTHER_HOST_SESSION = "local_00000000-0000-4000-8000-00000000000b";

function owner(over: Partial<FolderOwner> = {}): FolderOwner {
  return {
    generation: `${OTHER_EPOCH}.1`,
    origin: HERE,
    session: { id: "session-a", hostSessionId: HOST_SESSION },
    ...over,
  };
}

export { HERE, HOST_SESSION, OTHER_HOST_SESSION, owner, PID, START };
