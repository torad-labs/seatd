import { argumentsOf } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf } from "./result-field-readers.ts";
import type { VerbShape as ProtocolVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseSeatOnly, type SeatArguments } from "./verbs-seat-or-nothing.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly sessionInspect: ProtocolVerbShape<SeatArguments, SessionInspection>;
    readonly sessionBind: ProtocolVerbShape<SessionBindArguments, SessionInspection>;
    readonly sessionClear: ProtocolVerbShape<SessionClearArguments, SessionInspection>;
  }
}

const SESSION_IDENTITY_CAPABILITY = "session-identity";
const CAPABILITY_PLACE = 18;
const SELECTION = /^[a-f0-9]{64}$/u;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

interface SessionCandidate {
  readonly sessionId: string;
  readonly path: string;
}

interface SessionInspection {
  readonly seat: string;
  readonly state: "bound" | "known" | "ambiguous" | "unknown" | "none";
  readonly reason: string;
  readonly selection: string | null;
  readonly coverage: "scope" | "tree" | "unknown";
  readonly sessionId: string | null;
  readonly candidates: readonly SessionCandidate[];
}

interface SessionClearArguments extends SeatArguments {
  readonly selection: string;
}

interface SessionBindArguments extends SessionClearArguments {
  readonly sessionId: string;
}

function parseSessionClear(args: JsonObject | undefined): ParseResult<SessionClearArguments> {
  const seat = parseSeatOnly(args);
  const { selection } = argumentsOf(args);
  if (!seat.ok) {
    return seat;
  }
  if (typeof selection !== "string" || !SELECTION.test(selection)) {
    return malformed("session selection must come from sessionInspect");
  }
  return ok({ ...seat.value, selection });
}

function parseSessionBind(args: JsonObject | undefined): ParseResult<SessionBindArguments> {
  const selected = parseSessionClear(args);
  const { sessionId } = argumentsOf(args);
  if (!selected.ok) {
    return selected;
  }
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
    return malformed("sessionId must be a plain session file name");
  }
  return ok({ ...selected.value, sessionId });
}

function readSessionInspection(result: JsonValue): ParseResult<SessionInspection> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const { seat, state, reason, selection, coverage, sessionId, candidates } = shape.value;
  if (
    typeof seat !== "string" ||
    typeof reason !== "string" ||
    !(selection === null || typeof selection === "string") ||
    !(sessionId === null || typeof sessionId === "string") ||
    typeof state !== "string" ||
    typeof coverage !== "string" ||
    !Array.isArray(candidates)
  ) {
    return malformed("invalid session inspection result");
  }
  const read: SessionCandidate[] = [];
  for (const candidate of candidates) {
    const record = objectOf(candidate);
    if (!record.ok || typeof record.value.sessionId !== "string" || typeof record.value.path !== "string") {
      return malformed("invalid session candidate");
    }
    read.push({ sessionId: record.value.sessionId, path: record.value.path });
  }
  return ok({
    seat,
    state: inspectionStateOf(state),
    reason,
    selection,
    coverage: coverageOf(coverage),
    sessionId,
    candidates: read,
  });
}

function inspectionStateOf(state: string): SessionInspection["state"] {
  if (state === "bound" || state === "known" || state === "ambiguous" || state === "none") {
    return state;
  }
  return "unknown";
}

function coverageOf(coverage: string): SessionInspection["coverage"] {
  if (coverage === "scope" || coverage === "tree") {
    return coverage;
  }
  return "unknown";
}

const SESSION_INSPECT_VERB: VerbSpec<SeatArguments, SessionInspection> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "watch",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SESSION_IDENTITY_CAPABILITY,
  addedCapabilities: [{ capability: SESSION_IDENTITY_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseSeatOnly,
  readResult: readSessionInspection,
};
const SESSION_BIND_VERB: VerbSpec<SessionBindArguments, SessionInspection> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SESSION_IDENTITY_CAPABILITY,
  parseArguments: parseSessionBind,
  readResult: readSessionInspection,
};
const SESSION_CLEAR_VERB: VerbSpec<SessionClearArguments, SessionInspection> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SESSION_IDENTITY_CAPABILITY,
  parseArguments: parseSessionClear,
  readResult: readSessionInspection,
};

export type { SessionBindArguments, SessionCandidate, SessionClearArguments, SessionInspection };
export { SESSION_BIND_VERB, SESSION_CLEAR_VERB, SESSION_IDENTITY_CAPABILITY, SESSION_INSPECT_VERB };
