import { parsedSeatLine } from "./pipe-open-turn.policy.ts";

/*
 * Whether a top-level `result` line ends a turn. A program replays history when it resumes, and a relay can hand the
 * same line over twice, so a line that reads as a result is not always one turn ending: only the first sighting of a
 * result's identity is. The launcher's turn watch decides it here, for every launch alike, before the turn ledger,
 * the open questions or the fleet meter hear of the line. None of them decides it again, and none can veto it.
 *
 * A subagent's result never comes here: `seatLineOf` reads a line with a `parent_tool_use_id` as no result at all.
 */

const RESULT_UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

/**
 * What one result line is to the stream it came on.
 * - `fresh`: the first sighting of its identity; it ends its turn.
 * - `unidentified`: no usable identity (an older program's result); it ends a turn by the order it came in, and
 *   nothing can be said of whether it was seen before.
 * - `replay`: the program marked it history (`isReplay`); it ends nothing.
 * - `duplicate`: its identity was seen before on this launch; it ends nothing.
 * - `unreadable`: it starts as a result and is no JSON object, so Desktop reads no result in it either; it ends
 *   nothing.
 */
type ResultDisposition = "fresh" | "unidentified" | "replay" | "duplicate" | "unreadable";

/** One result line read once: what it is, its frame for whoever reads its usage, and a fresh result's identity. */
interface ResultRead {
  readonly disposition: ResultDisposition;
  readonly frame: Readonly<Record<string, unknown>> | undefined;
  /** The identity a `fresh` result adds to those seen. */
  readonly key?: string;
}

/** A result's identity in one spelling: a UUID differing only by case names the same result. */
function resultKeyOf(frame: Readonly<Record<string, unknown>>): string | undefined {
  const id = frame.uuid;
  if (typeof id === "string" && RESULT_UUID.test(id)) {
    return id.toLowerCase();
  }
  return undefined;
}

/**
 * Reads a result line against the identities `seen` on this launch. The turn watch keeps them for the launch's life,
 * across a program replaced under the seat: a resumed conversation replays results of the program before it.
 */
function readResult(seen: ReadonlySet<string>, line: string): ResultRead {
  const frame = parsedSeatLine(line);
  if (frame === undefined) {
    return { disposition: "unreadable", frame };
  }
  if (frame.isReplay === true) {
    return { disposition: "replay", frame };
  }
  const key = resultKeyOf(frame);
  if (key === undefined) {
    return { disposition: "unidentified", frame };
  }
  if (seen.has(key)) {
    return { disposition: "duplicate", frame };
  }
  return { disposition: "fresh", frame, key };
}

/** Whether a result of this disposition ends a turn, and with it the questions asked in it. */
function endsTurn(disposition: ResultDisposition): boolean {
  return disposition === "fresh" || disposition === "unidentified";
}

export type { ResultDisposition, ResultRead };
export { endsTurn, readResult };
