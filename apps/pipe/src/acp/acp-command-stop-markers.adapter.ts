import {
  isUnsignalledSync,
  readStopMarkSync,
  removeStopMarkSync,
  removeUnsignalledSync,
  writeStopMarkSync,
  writeUnsignalledSync,
} from "../adapters/host-files/launch-carry-files.adapter.ts";
import {
  isInLedgerSync,
  removeFromLedgerSync,
  writeLedgerSync,
} from "../adapters/host-files/launch-stop-ledger-files.adapter.ts";
import { wasAnnouncedUnsignalled } from "../adapters/host-files/launch-token.adapter.ts";
import { describeError } from "./acp-error.policy.ts";

/*
 * The mark a command stop leaves on a launch (`acp-command-stop.adapter.ts`), in the launch witness's own folder. Stop
 * alone sends a command SIGTERM at most once; the person is asked before anything more is sent. The connection that
 * sent it may be gone when Stop is pressed again (its `agy` was lost, or its translator ended and another took the
 * folder over), so what was done is read from the folder, not from the connection's memory. The mark is written as an
 * intent before the signal and completed after it: a translator that dies between the two leaves an intent, which says
 * the signal may have been sent. Any mark, and a mark that cannot be read, means a press of Stop only watches the
 * launch from then on, until the person says more. It names the launch by its token alone.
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
 *
 * Everything in the folder is restored with it, though: a folder put back whole from before a stop holds the record
 * that no stop was begun and no mark, and so says, of a launch that was signalled, that nothing was done to it. So a
 * stop that begins also says so beside the folder (`writeLedgerSync`, `launch-carry-files.adapter.ts`), where nothing
 * that restores the folder reaches, before any signal. A launch the folder says no stop was begun on, by its record or
 * by having had none to lose, while what is beside the folder says one was, has lost what was done to it: a stop of it
 * is `uncertain` and sends nothing, and its row says that its state is not known (`isHistoryLost`). That holds for a
 * launch an older build's hook announced as well, which has nothing in its folder that could show such a loss.
 */

const INTENT = "intent\n";
const SENT = "sent\n";

/** What stops did to a launch before, as far as its folder says (`markOf`). */
type StopMark = "none" | "sent" | "uncertain";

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
function markOf(place: MarkPlace, token: string): StopMark {
  if (place.witnessDir === undefined) {
    return "uncertain";
  }
  const said = folderMarkOf({ ...place, witnessDir: place.witnessDir }, token);
  if (said !== "none") {
    return said;
  }
  try {
    if (isInLedgerSync(place.witnessDir, "signalled", token)) {
      place.log?.(
        "seatd-pipe: a launch's folder says no stop was begun on it, and a stop was: what was done to it was lost, and it is not signalled again",
      );
      return "uncertain";
    }
    return "none";
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: what a stop did to a launch could not be read (${describeError(error)})`);
    return "uncertain";
  }
}

/**
 * Whether what was done to the launch is lost, or not known (`markOf` is `uncertain`): a Stop of it sends nothing, so
 * its row says its state is not known rather than that it can be stopped. Never of a launch that is not one told
 * launch.
 */
function isHistoryLost(witnessDir: string, token: string | undefined): boolean {
  if (token === undefined || token === "ambiguous") {
    return false;
  }
  return markOf({ witnessDir }, token) === "uncertain";
}

/** What the launch's own folder says a stop did to it (`markOf`), with nothing beside it asked. */
function folderMarkOf(place: MarkPlace & { readonly witnessDir: string }, token: string): StopMark {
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
 * Records that the launch is about to be signalled, in its folder and beside it, and takes away its record that no
 * stop was begun: the mark is in place first, so the launch is never without both. False when either could not be done.
 */
function noteIntent(place: MarkPlace, token: string): boolean {
  if (place.witnessDir === undefined) {
    return false;
  }
  try {
    writeStopMarkSync(place.witnessDir, token, INTENT);
    writeLedgerSync(place.witnessDir, "signalled", token);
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
 * first, then what was kept beside the folder, and only then is the mark removed. An intent that cannot be taken back so stays an intent.
 */
function forgetIntent(place: MarkPlace, token: string): void {
  if (place.witnessDir === undefined) {
    return;
  }
  try {
    writeUnsignalledSync(place.witnessDir, token);
    removeFromLedgerSync(place.witnessDir, "signalled", token);
    removeStopMarkSync(place.witnessDir, token);
  } catch (error: unknown) {
    place.log?.(`seatd-pipe: a stop's mark could not be removed (${describeError(error)})`);
  }
}

export type { StopMark };
export { forgetIntent, isHistoryLost, markOf, noteIntent, noteSent };
