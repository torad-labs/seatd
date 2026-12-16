import {
  isUnsignalledSync,
  readStopMarkSync,
  removeStopMarkSync,
  removeUnsignalledSync,
  writeStopMarkSync,
  writeUnsignalledSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import { wasAnnouncedUnsignalled } from "../adapters/host-files/launch-token.adapter.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * The mark a command stop leaves on a launch (`acp-command-stop.adapter.ts`), in the launch witness's own folder. A
 * command is sent SIGTERM at most once. The connection that sent it may be gone when Stop is pressed again (its `agy`
 * was lost, or its translator ended and another took the folder over), so what was done is read from the folder, not
 * from the connection's memory. The mark is written as an intent before the signal and completed after it: a
 * translator that dies between the two leaves an intent, which says the signal may have been sent. Any mark, and a
 * mark that cannot be read, means the launch is only watched from then on. It names the launch by its token alone.
 *
 * That no stop was ever begun on a launch is something the folder says too, and never something a missing mark says.
 * A launch has a record of it from the moment its hook announced it (`unsignalled/<token>`,
 * `launch-witness-files.adapter.ts`). The record gives place to the mark when a stop begins, and is put back only
 * when that stop's signal was verifiably never delivered. So a launch has one of the two. One with neither has lost
 * what was done to it, whether that was nothing or a signal: a stop of it is `uncertain`, and sends nothing.
 *
 * The record is gone before any signal is sent (`noteIntent`), so no stop leaves a mark that says its signal was
 * sent beside the record that none was begun. A folder that holds both says two things of one launch, and which of
 * them is so nothing tells: a stop of it is `uncertain` too. It sends nothing, and no signal is claimed for it.
 *
 * That holds for a launch announced with the record made, which its token says (`launch-token.adapter.ts`). A launch
 * announced with none, by a hook older than the record or in a folder with no place for one, never had it to lose:
 * with no mark it is one no stop was begun on, as every launch was before there was such a record.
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
 * says no stop was begun on it, by the record its announcement made, or the launch was announced with no such record.
 * A mark that cannot be read is `uncertain`, as an intent with no completion is, and so is a launch announced with
 * the record that has neither it nor a mark: what is missing is not known never to have been. `sent` only when the
 * mark says so and the record that no stop was begun is gone, as the stop that sent it left them: a completed mark
 * beside that record is `uncertain`.
 */
function markOf(place: MarkPlace, token: string): "none" | "sent" | "uncertain" {
  if (place.witnessDir === undefined) {
    return "uncertain";
  }
  try {
    const mark = readStopMarkSync(place.witnessDir, token);
    if (mark === SENT) {
      if (isUnsignalledSync(place.witnessDir, token)) {
        place.log?.(
          "seatd-pipe: a launch has both a stop's mark that its signal was sent and its record that no stop was begun: what was done to it is not known",
        );
        return "uncertain";
      }
      return "sent";
    }
    if (mark !== undefined) {
      return "uncertain";
    }
    if (isUnsignalledSync(place.witnessDir, token) || !wasAnnouncedUnsignalled(token)) {
      return "none";
    }
    place.log?.(
      "seatd-pipe: a launch has neither a stop's mark nor its record that no stop was begun: what was done to it is not known",
    );
    return "uncertain";
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: a stop's mark could not be read (${describeError(error)})`);
    return "uncertain";
  }
}

/**
 * Records that the launch is about to be signalled, and takes away its record that no stop was begun: the mark is in
 * place first, so the launch is never without both. False when either could not be done: then nothing is sent.
 */
function noteIntent(place: MarkPlace, token: string): boolean {
  if (place.witnessDir === undefined) {
    return false;
  }
  try {
    writeStopMarkSync(place.witnessDir, token, INTENT);
    removeUnsignalledSync(place.witnessDir, token);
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

/**
 * Takes back an intent whose signal was verifiably not delivered: the record that no stop was begun is put back
 * first, and only then is the mark removed. An intent that cannot be taken back so stays an intent.
 */
function forgetIntent(place: MarkPlace, token: string): void {
  if (place.witnessDir === undefined) {
    return;
  }
  try {
    writeUnsignalledSync(place.witnessDir, token);
    removeStopMarkSync(place.witnessDir, token);
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: a stop's mark could not be removed (${describeError(error)})`);
  }
}

export { forgetIntent, markOf, noteIntent, noteSent };
