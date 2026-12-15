import {
  readStopMarkSync,
  removeStopMarkSync,
  writeStopMarkSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * The mark a command stop leaves on a launch (`acp-command-stop.adapter.ts`), in the launch witness's own folder. A
 * command is sent SIGTERM at most once. The connection that sent it may be gone when Stop is pressed again (its `agy`
 * was lost, or its translator ended and another took the folder over), so what was done is read from the folder, not
 * from the connection's memory. The mark is written as an intent before the signal and completed after it: a
 * translator that dies between the two leaves an intent, which says the signal may have been sent. Any mark, and a
 * mark that cannot be read, means the launch is only watched from then on. It names the launch by its token alone.
 */

const INTENT = "intent\n";
const SENT = "sent\n";

/** Where a stop's marks are kept, and where it says what it could not read or write. */
interface MarkPlace {
  readonly witnessDir: string | undefined;
  log?(line: string): void;
}

/**
 * What a stop did to the launch before, on this connection or one before it: `none` only when the folder positively
 * has no mark for it. A mark that cannot be read is `uncertain`, as an intent with no completion is.
 */
function markOf(place: MarkPlace, token: string): "none" | "sent" | "uncertain" {
  if (place.witnessDir === undefined) {
    return "none";
  }
  try {
    const mark = readStopMarkSync(place.witnessDir, token);
    if (mark === undefined) {
      return "none";
    }
    if (mark === SENT) {
      return "sent";
    }
    return "uncertain";
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: a stop's mark could not be read (${describeError(error)})`);
    return "uncertain";
  }
}

/** Records that the launch is about to be signalled. False when that could not be written: then nothing is sent. */
function noteIntent(place: MarkPlace, token: string): boolean {
  if (place.witnessDir === undefined) {
    return false;
  }
  try {
    writeStopMarkSync(place.witnessDir, token, INTENT);
    return true;
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: a stop's mark could not be written (${describeError(error)})`);
    return false;
  }
}

/** Records that the signal was delivered. A mark left as an intent says the same to every later stop. */
function noteSent(place: MarkPlace, token: string): void {
  if (place.witnessDir === undefined) {
    return;
  }
  try {
    writeStopMarkSync(place.witnessDir, token, SENT);
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: a stop's mark could not be completed (${describeError(error)})`);
  }
}

/** Takes back an intent whose signal was verifiably not delivered. One that cannot be removed stays an intent. */
function forgetIntent(place: MarkPlace, token: string): void {
  if (place.witnessDir === undefined) {
    return;
  }
  try {
    removeStopMarkSync(place.witnessDir, token);
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: a stop's mark could not be removed (${describeError(error)})`);
  }
}

export { forgetIntent, markOf, noteIntent, noteSent };
