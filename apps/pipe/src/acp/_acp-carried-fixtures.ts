import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import type { FolderHolder, FolderOwner } from "./acp-carried-records.policy.ts";

/*
 * The folders the carried-launch policy tests reason about (`acp-carried-launches.policy.test.ts`): one held by
 * another translator on this host, and what the host answers for that translator's pid.
 */

const EPOCH_DIGITS = 32;
const EPOCH = "0".repeat(EPOCH_DIGITS);
const OTHER_EPOCH = "1".repeat(EPOCH_DIGITS);
const PID = 4242;
const START = "48211937";
const HERE = { pidDomain: "pid:[1]", bootId: "boot-1" };
const HOST_SESSION = "local_00000000-0000-4000-8000-00000000000a";
const OTHER_HOST_SESSION = "local_00000000-0000-4000-8000-00000000000b";

function holder(over: Partial<FolderHolder> = {}): FolderHolder {
  return { epoch: OTHER_EPOCH, pid: PID, start: START, ...HERE, ...over };
}

function owner(over: Partial<FolderOwner> = {}): FolderOwner {
  return {
    generation: `${OTHER_EPOCH}.1`,
    origin: HERE,
    holder: holder(),
    session: { id: "session-a", hostSessionId: HOST_SESSION },
    isReleased: false,
    ...over,
  };
}

function running(start: string): Read<ProcessIdentity> {
  const parsed = parseProcessStart(start);
  if (parsed === undefined) {
    throw new Error(`${start} is not a process start`);
  }
  return { kind: "known", value: { pid: PID, start: parsed, parent: 1, terminal: 0 } };
}

export { EPOCH, HERE, HOST_SESSION, holder, OTHER_HOST_SESSION, owner, PID, running, START };
