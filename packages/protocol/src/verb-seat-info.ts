import { readChangedScope, type ScopedSeat } from "./changed-scope.ts";
import { isJsonObjectValue } from "./field-readers.ts";
import type { IsolationSummary } from "./isolation.types.ts";
import { readIsolation } from "./isolation-summary.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  isNumber,
  isString,
  type OrUnknown,
  objectOf,
  requireBoolean,
  requireMember,
  requireNullable,
  requireNumber,
  requireString,
  stringOrUndefined,
} from "./result-field-readers.ts";
import { readSeatClassificationFields, type SeatClassificationResult } from "./seat-classification.ts";
import { readSeatLaunchSection, type SeatLaunchSection } from "./seat-launch.ts";
import type { VerbShape as SeatInfoVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseSeatOnly, type SeatArguments } from "./verbs-seat-or-nothing.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly seatInfo: SeatInfoVerbShape<SeatArguments, SeatInfoResult>;
  }
}

const CAPABILITY_PLACE = 21;

const SEAT_INFO_STATES: readonly SeatInfoState[] = ["spawning", "live", "killing", "exited"];

/** The seat's process: its pid while it has one, and how it ended once it did. */
interface SeatInfoProcess {
  readonly state: OrUnknown<SeatInfoState>;
  readonly pid: number | undefined;
  readonly exitCode: number | undefined;
  /** The signal's name, such as `SIGTERM`, when one ended the process. */
  readonly signal: string | undefined;
  /** Undefined when the seat has no running process, or no foreground group the daemon can read. */
  readonly foreground: SeatForeground | undefined;
}

/** What the daemon does around the process: who watches it, and what it keeps of it. */
interface SeatInfoKeeping {
  /** The streams that show the seat's screen now: raw and viewport attaches, read-only ones included. */
  readonly viewers: number;
  /** Whether the seat stays, its screen readable, once its process exits, until it is killed or respawned. */
  readonly isRetainedOnExit: boolean;
  /** The file every byte the seat's process writes is appended to, while one is set. */
  readonly outputLog: string | undefined;
}

function isForeground(value: JsonValue): value is JsonObject & { pid: number; command: string } {
  return isJsonObjectValue(value) && typeof value.pid === "number" && typeof value.command === "string";
}

function readProcess(fields: JsonObject): ParseResult<SeatInfoProcess> {
  const state = requireMember(fields, "state", { members: SEAT_INFO_STATES });
  if (!state.ok) {
    return state;
  }
  const pid = requireNullable(fields, "pid", { isValue: isNumber });
  if (!pid.ok) {
    return pid;
  }
  const exitCode = requireNullable(fields, "exitCode", { isValue: isNumber });
  if (!exitCode.ok) {
    return exitCode;
  }
  const signal = requireNullable(fields, "signal", { isValue: isString });
  if (!signal.ok) {
    return signal;
  }
  const foreground = requireNullable(fields, "foreground", { isValue: isForeground });
  if (!foreground.ok) {
    return foreground;
  }
  let running: SeatForeground | undefined;
  if (foreground.value !== undefined) {
    running = { pid: foreground.value.pid, command: foreground.value.command };
  }
  return ok({
    state: state.value,
    pid: pid.value,
    exitCode: exitCode.value,
    signal: signal.value,
    foreground: running,
  });
}

function readKeeping(fields: JsonObject): ParseResult<SeatInfoKeeping> {
  const viewers = requireNumber(fields, "viewers");
  if (!viewers.ok) {
    return viewers;
  }
  if (viewers.value < 0) {
    return malformed("reply viewers is negative");
  }
  const remainsOnExit = requireBoolean(fields, "remainsOnExit");
  if (!remainsOnExit.ok) {
    return remainsOnExit;
  }
  const outputLog = requireNullable(fields, "outputLog", { isValue: isString });
  if (!outputLog.ok) {
    return outputLog;
  }
  return ok({ viewers: viewers.value, isRetainedOnExit: remainsOnExit.value, outputLog: outputLog.value });
}

/**
 * Offered when the daemon serves `seatInfo`: the facts about one seat that a terminal multiplexer answers from a
 * pane: whether its process runs and how it ended, who is looking at it, and which program holds its terminal.
 */
export const SEAT_INFO_CAPABILITY = "seat-info";

/** Where a seat stands: starting, running, being killed, or exited and still kept. */
export type SeatInfoState = "spawning" | "live" | "killing" | "exited";

/** The process group in the foreground of the seat's terminal, by its leader. */
export interface SeatForeground {
  readonly pid: number;
  /** The leader's command name, as `/proc/<pid>/comm` holds it. */
  readonly command: string;
}

export interface SeatInfoResult
  extends SeatInfoProcess,
    SeatInfoKeeping,
    SeatClassificationResult,
    ScopedSeat {
  readonly isolation?: IsolationSummary | undefined;
  readonly seat: string;
  /**
   * What the seat runs, where, who started it and since when, appended after every field above; undefined from a
   * daemon that predates it and for a seat it has no launch for.
   */
  readonly launch?: SeatLaunchSection | undefined;
  /**
   * The absolute path of the seat's turn-inbox socket, under the name the seat answers to (docs/harness-profiles.md), appended
   * after `launch`; undefined for a seat with none and from a daemon that predates it.
   */
  readonly inbox?: string | undefined;
  /**
   * Claude Desktop's id for the Code session that started a pipe seat (docs/architecture.md section 3), appended last;
   * undefined for every other seat and from a daemon that predates it.
   */
  readonly hostSession?: string | undefined;
}

/** Every field the daemon always sends; one sent as null reads as undefined, one missing fails the reply. */
export function readSeatInfoResult(result: JsonValue): ParseResult<SeatInfoResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const seat = requireString(shape.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const process = readProcess(shape.value);
  if (!process.ok) {
    return process;
  }
  const keeping = readKeeping(shape.value);
  if (!keeping.ok) {
    return keeping;
  }
  const classification = readSeatClassificationFields(shape.value);
  if (!classification.ok) {
    return classification;
  }
  return ok({
    seat: seat.value,
    ...process.value,
    ...keeping.value,
    isolation: readIsolation(shape.value.isolation),
    launch: readSeatLaunchSection(shape.value),
    inbox: stringOrUndefined(shape.value, "inbox"),
    hostSession: stringOrUndefined(shape.value, "hostSession"),
    ...classification.value,
    ...readChangedScope(shape.value),
  });
}

/** The host, a role and a seat ask about any seat; an attach principal may not. */
export const SEAT_INFO_VERB: VerbSpec<SeatArguments, SeatInfoResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SEAT_INFO_CAPABILITY,
  addedCapabilities: [{ capability: SEAT_INFO_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseSeatOnly,
  readResult: readSeatInfoResult,
};
