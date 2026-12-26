import { argumentsOf, strictOptionalStringField } from "./field-readers.ts";
import { isHostSession } from "./host-session.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  memberOrUnknown,
  type OrUnknown,
  objectOf,
  requireMember,
  requireNumber,
  requireString,
  stringOrUndefined,
} from "./result-field-readers.ts";
import type { VerbShape as ResolveVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly resolveSession: ResolveVerbShape<ResolveSessionArguments, ResolveSessionResult>;
  }
}

/*
 * `resolveSession`, a session reference turned into the seat that runs it (35-durable-turn-inbox.md section 8). It
 * reads seatd's own seat table and nothing else. A reference no live seat of this daemon answers comes back as a
 * refusal by name, in the reply and never as a guess, so a surface reads why and the seat when one was found.
 */

const DURABLE_INBOX_CAPABILITY = "durable-inbox";
const CAPABILITY_PLACE = 41;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const SEAT_IOS = ["pty", "pipe"] as const;
const RESOLVE_REFUSALS = [
  "session-not-held",
  "session-ambiguous",
  "no-such-seat",
  "no-such-desktop-session",
  "ref-mismatch",
  "no-inbox",
] as const;
const NO_INBOX_DETAILS = ["no-input-box", "shell-seat", "no-pipe-inbox"] as const;

type SeatIo = (typeof SEAT_IOS)[number];
type ResolveRefusalReason = (typeof RESOLVE_REFUSALS)[number];
type NoInboxDetail = (typeof NO_INBOX_DETAILS)[number];

/** The plan's session reference: at least one field, and the ones given must name the same seat. */
interface ResolveSessionArguments {
  readonly sessionId?: string;
  readonly desktopId?: string;
  readonly seat?: string;
}

/** A live seat as resolution names it. */
interface ResolvedSeat {
  /** The name its process was launched under, which stays its key and the store's. */
  readonly seat: string;
  /** The name it is called by now. */
  readonly name: string;
  /** The start of its process, epoch ms: what a message line carries as `run` (section 6.3). */
  readonly run: number;
  readonly io: OrUnknown<SeatIo>;
}

/** The seat, its run and its socket, with the Desktop session and the program's session when seatd knows them. */
interface SessionResolution extends ResolvedSeat {
  readonly kind: "resolved";
  readonly inbox: string;
  readonly desktopId: string | undefined;
  readonly sessionId: string | undefined;
}

/** Why no socket is answered. `seat` is the seat found, which only `no-inbox` names. */
interface ResolveRefusal {
  readonly kind: "refused";
  readonly reason: OrUnknown<ResolveRefusalReason>;
  readonly detail: string | undefined;
  readonly seat: ResolvedSeat | undefined;
}

type ResolveSessionResult = SessionResolution | ResolveRefusal;

function parseResolveSession(args: JsonObject | undefined): ParseResult<ResolveSessionArguments> {
  const fields = argumentsOf(args);
  const sessionId = strictOptionalStringField(fields, "sessionId");
  const desktopId = strictOptionalStringField(fields, "desktopId");
  const seat = strictOptionalStringField(fields, "seat");
  if (!(sessionId.ok && desktopId.ok && seat.ok)) {
    return malformed("sessionId, desktopId and seat must each be a string when given");
  }
  if (sessionId.value === undefined && desktopId.value === undefined && seat.value === undefined) {
    return malformed("name a sessionId, a desktopId or a seat");
  }
  if (sessionId.value !== undefined && !SESSION_ID.test(sessionId.value)) {
    return malformed("sessionId must be a plain session file name");
  }
  if (desktopId.value !== undefined && !isHostSession(desktopId.value)) {
    return malformed("desktopId must be a Claude Desktop session id: local_ and a lowercase uuid");
  }
  return ok({
    ...presentText("sessionId", sessionId.value),
    ...presentText("desktopId", desktopId.value),
    ...presentText("seat", seat.value),
  });
}

function presentText(key: keyof ResolveSessionArguments, value: string | undefined): ResolveSessionArguments {
  if (value === undefined) {
    return {};
  }
  return { [key]: value };
}

function readSeat(fields: JsonObject): ParseResult<ResolvedSeat> {
  const seat = requireString(fields, "seat");
  const name = requireString(fields, "name");
  const run = requireNumber(fields, "run");
  const io = requireMember(fields, "io", { members: SEAT_IOS });
  if (!seat.ok) {
    return seat;
  }
  if (!name.ok) {
    return name;
  }
  if (!run.ok) {
    return run;
  }
  if (!io.ok) {
    return io;
  }
  return ok({ seat: seat.value, name: name.value, run: run.value, io: io.value });
}

function readRefusal(fields: JsonObject): ParseResult<ResolveRefusal> {
  const reason = memberOrUnknown(fields, "refused", { members: RESOLVE_REFUSALS });
  let seat: ResolvedSeat | undefined;
  if (typeof fields.seat === "string") {
    const found = readSeat(fields);
    if (!found.ok) {
      return found;
    }
    seat = found.value;
  }
  return ok({ kind: "refused", reason, detail: stringOrUndefined(fields, "detail"), seat });
}

function readResolveSessionResult(result: JsonValue): ParseResult<ResolveSessionResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const fields = shape.value;
  if (typeof fields.refused === "string") {
    return readRefusal(fields);
  }
  const seat = readSeat(fields);
  if (!seat.ok) {
    return seat;
  }
  const inbox = requireString(fields, "inbox");
  if (!inbox.ok) {
    return inbox;
  }
  return ok({
    kind: "resolved",
    ...seat.value,
    inbox: inbox.value,
    desktopId: stringOrUndefined(fields, "desktopId"),
    sessionId: stringOrUndefined(fields, "sessionId"),
  });
}

/** A seat's part of a reply, as the daemon writes it. */
function seatJson(seat: ResolvedSeat): JsonObject {
  return { seat: seat.seat, name: seat.name, run: seat.run, io: seat.io };
}

/** The reply's JSON: a resolution's fields, or `refused` with its detail and the seat it found, each only when it has one. */
function resolveSessionJson(result: ResolveSessionResult): JsonObject {
  if (result.kind === "refused") {
    let found: JsonObject = {};
    if (result.seat !== undefined) {
      found = seatJson(result.seat);
    }
    return { refused: result.reason, ...optionalJson("detail", result.detail), ...found };
  }
  return {
    ...seatJson(result),
    inbox: result.inbox,
    ...optionalJson("desktopId", result.desktopId),
    ...optionalJson("sessionId", result.sessionId),
  };
}

function optionalJson(key: string, value: string | undefined): JsonObject {
  if (value === undefined) {
    return {};
  }
  return { [key]: value };
}

const RESOLVE_SESSION_VERB: VerbSpec<ResolveSessionArguments, ResolveSessionResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: undefined,
  capability: DURABLE_INBOX_CAPABILITY,
  addedCapabilities: [{ capability: DURABLE_INBOX_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseResolveSession,
  readResult: readResolveSessionResult,
};

export type {
  NoInboxDetail,
  ResolvedSeat,
  ResolveRefusal,
  ResolveRefusalReason,
  ResolveSessionArguments,
  ResolveSessionResult,
  SeatIo,
  SessionResolution,
};
export {
  DURABLE_INBOX_CAPABILITY,
  NO_INBOX_DETAILS,
  RESOLVE_REFUSALS,
  RESOLVE_SESSION_VERB,
  resolveSessionJson,
};
