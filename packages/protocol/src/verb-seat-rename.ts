import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireBoolean, requireString } from "./result-field-readers.ts";
import type { VerbShape as SeatRenameVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly seatRename: SeatRenameVerbShape<SeatRenameArguments, SeatRenameResult>;
  }
}

const CAPABILITY_PLACE = 36;

/**
 * The verbs whose target names a declaration, or a seat to make from one. A seat renamed while it runs answers to its
 * new name through them only while its process runs; once it ended, its declaration is under the new name, and the
 * verb takes the name as it is (docs/architecture.md section 5).
 */
const DECLARED_TARGET_VERBS: ReadonlySet<string> = new Set([
  "declare",
  "undeclare",
  "start",
  "resume",
  "restart",
]);
const SEAT_RENAME_CAPABILITY = "seat-rename";
/** Its place in the hello, after `capacity-wait`. */
const PIPE_SEAT_RENAME_PLACE = 50;
/**
 * This daemon renames a running pipe seat too, and keeps the name while its launcher registers the same process again,
 * after a lost connection or a restart of the daemon. A daemon without it refuses a pipe seat's rename.
 */
const PIPE_SEAT_RENAME_CAPABILITY = "pipe-seat-rename";

/**
 * `seatRename`, a running seat called by a new name while its process runs, as `tmux rename-window` renames a window
 * (docs/architecture.md section 5). The seat is named by any name it answers to; a declared seat that is not running
 * is renamed in its declaration.
 */
interface SeatRenameArguments {
  readonly seat: string;
  readonly to: string;
}

/** The seat as it is called now, what it was called before, and the name its process was launched under. */
interface SeatRenameResult {
  readonly seat: string;
  readonly from: string;
  /** The name the seat's process carries in `SEATD_SEAT`, which reaches the seat for the process's life. */
  readonly launchedAs: string;
  /** Whether the seat's harness session was given the new name too (docs/architecture.md section 3). */
  readonly isSessionNamed: boolean;
}

function parseSeatRename(args: JsonObject | undefined): ParseResult<SeatRenameArguments> {
  const fields = argumentsOf(args);
  const seat = requireStringField(fields, "seat");
  if (!seat.ok) {
    return seat;
  }
  const to = requireStringField(fields, "to");
  if (!to.ok) {
    return to;
  }
  return ok({ seat: seat.value, to: to.value });
}

function readSeatRenameResult(result: JsonValue): ParseResult<SeatRenameResult> {
  const fields = objectOf(result);
  if (!fields.ok) {
    return fields;
  }
  const seat = requireString(fields.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const from = requireString(fields.value, "from");
  if (!from.ok) {
    return from;
  }
  const launchedAs = requireString(fields.value, "launchedAs");
  if (!launchedAs.ok) {
    return launchedAs;
  }
  const isSessionNamed = requireBoolean(fields.value, "sessionNamed");
  if (!isSessionNamed.ok) {
    return isSessionNamed;
  }
  return ok({
    seat: seat.value,
    from: from.value,
    launchedAs: launchedAs.value,
    isSessionNamed: isSessionNamed.value,
  });
}

const SEAT_RENAME_VERB: VerbSpec<SeatRenameArguments, SeatRenameResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SEAT_RENAME_CAPABILITY,
  addedCapabilities: [
    { capability: SEAT_RENAME_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
    { capability: PIPE_SEAT_RENAME_CAPABILITY, place: PIPE_SEAT_RENAME_PLACE, optIn: undefined },
  ],
  parseArguments: parseSeatRename,
  readResult: readSeatRenameResult,
};

export type { SeatRenameArguments, SeatRenameResult };
export {
  DECLARED_TARGET_VERBS,
  PIPE_SEAT_RENAME_CAPABILITY,
  readSeatRenameResult,
  SEAT_RENAME_CAPABILITY,
  SEAT_RENAME_VERB,
};
