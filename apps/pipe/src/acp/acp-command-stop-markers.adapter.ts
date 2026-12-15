import { noteSignalledSync, wasSignalledSync } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * The mark a command stop leaves on a launch it has signalled (`acp-command-stop.adapter.ts`), in the launch
 * witness's own folder. A command is sent SIGTERM once. The connection that sent it may be gone when Stop is pressed
 * again (its `agy` was lost, or its translator ended and another took the folder over), so what was done is read
 * from the folder, not from the connection's memory. The mark is written once the signal has been delivered, and
 * names the launch by its token alone.
 */

/** Where a stop's marks are kept, and where it says what it could not read or write. */
interface MarkPlace {
  readonly witnessDir: string | undefined;
  log?(line: string): void;
}

/**
 * Whether a stop already signalled the launch, on this connection or one before it. A mark that cannot be read is
 * none: the stop then signals, which is what was asked.
 */
function wasSignalled(place: MarkPlace, token: string): boolean {
  if (place.witnessDir === undefined) {
    return false;
  }
  try {
    return wasSignalledSync(place.witnessDir, token);
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: a stop's mark could not be read (${describeError(error)})`);
    return false;
  }
}

function noteSignalled(place: MarkPlace, token: string): void {
  if (place.witnessDir === undefined) {
    return;
  }
  try {
    noteSignalledSync(place.witnessDir, token);
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: a stop's mark could not be written (${describeError(error)})`);
  }
}

export { noteSignalled, wasSignalled };
