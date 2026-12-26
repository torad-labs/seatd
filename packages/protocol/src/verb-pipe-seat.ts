import {
  argumentsOf,
  isJsonObjectValue,
  rawField,
  requireStringField,
  stringArrayField,
} from "./field-readers.ts";
import { parseHostSession } from "./host-session.ts";
import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  parseSeatClassification,
  type SeatClassificationInput,
  seatClassificationArgumentsOf,
} from "./seat-classification.ts";
import { parseSeatPlacement, type SeatPlacement } from "./seat-placement.ts";
import type { PipeReportArguments } from "./verb-pipe-report.ts";
import { isPid, optionalGeneration, optionalString, parsePipeReportEvent } from "./verb-pipe-report.ts";
import {
  type PipeReportResult,
  type PipeSpawnResult,
  readPipeReportResult,
  readPipeSpawnResult,
} from "./verb-pipe-seat-results.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `pipeSpawn` and `pipeReport` (32-pipe-seats.md). A pipe seat's caller starts the process with its own stdio and
 * reports its pid, replacements, and exit. Results live in `verb-pipe-seat-results.ts`.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly pipeSpawn: VerbShape<PipeSpawnArguments, PipeSpawnResult>;
    readonly pipeReport: VerbShape<PipeReportArguments, PipeReportResult>;
  }
}

const CAPABILITY_PLACE = 35;
const SWAP_REPORTS_PLACE = 42;
const PEER_SOCKET_PLACE = 43;
const PIPE_SEATS_CAPABILITY = "pipe-seats";
const PIPE_SWAP_REPORTS_CAPABILITY = "pipe-swap-reports";
/**
 * This daemon reaches a pipe seat's own bridge through the seat's pipe input, by the `bridge` mark in the session
 * record, whatever socket that record names. A launcher under such a daemon tells the bridge it may name the peer
 * socket it serves, so another program finds the session there (37-splice-bundled-seatd.md section 8).
 */
const PIPE_PEER_SOCKET_CAPABILITY = "pipe-peer-socket";

/**
 * A process its caller already runs, registered again after a restart of the daemon took its seat, or after the
 * caller lost its connection to a daemon that still runs it as a seat called by a new name.
 */
interface PipeAdoption {
  readonly pid: number;
  readonly scope: string | undefined;
  readonly token: string;
  /** The replacement generation the launcher is in; absent from older launchers. */
  readonly replacement?: number | undefined;
  /** The replacement generation the running conversation began in; absent from older launchers. */
  readonly conversationSince?: number | undefined;
}

interface PipeSpawnArguments extends SeatPlacement, SeatClassificationInput {
  readonly seat: string;
  readonly provider: string;
  readonly workDir: string;
  readonly extraArgs: readonly string[];
  readonly adopt: PipeAdoption | undefined;
  /** Claude Desktop's `local_<uuid>` id from `CLAUDE_CODE_HOST_SESSION_ID`; undefined if not from Desktop. */
  readonly hostSession: string | undefined;
}

/** A seat's token as the daemon mints it: 32 random bytes in lowercase hex. */
const SEAT_TOKEN = /^[0-9a-f]{64}$/u;

function parseAdoption(args: JsonObject): ParseResult<PipeAdoption | undefined> {
  const raw = rawField(args, "adopt");
  if (raw === undefined || raw === null) {
    return ok(undefined);
  }
  if (!isJsonObjectValue(raw)) {
    return malformed("adopt must be an object");
  }
  if (!isPid(raw.pid)) {
    return malformed("adopt.pid must be a positive safe integer");
  }
  const token = requireStringField(raw, "token");
  if (!(token.ok && SEAT_TOKEN.test(token.value))) {
    return malformed("adopt.token must be the seat token the process carries: 64 lowercase hex digits");
  }
  const scope = optionalString(raw.scope, "adopt.scope must be a string");
  if (!scope.ok) {
    return scope;
  }
  const replacement = optionalGeneration(
    raw.replacement,
    "adopt.replacement must be a non-negative safe integer",
  );
  if (!replacement.ok) {
    return replacement;
  }
  const conversationSince = optionalGeneration(
    raw.conversationSince,
    "adopt.conversationSince must be a non-negative safe integer",
  );
  if (!conversationSince.ok) {
    return conversationSince;
  }
  return ok({
    pid: raw.pid,
    scope: scope.value,
    token: token.value,
    ...(replacement.value !== undefined && { replacement: replacement.value }),
    ...(conversationSince.value !== undefined && { conversationSince: conversationSince.value }),
  });
}

/** An absolute path field, refused as relative with the reason given. */
function absoluteField(fields: JsonObject, key: string): ParseResult<string> {
  const value = requireStringField(fields, key);
  if (!value.ok) {
    return value;
  }
  if (!value.value.startsWith("/")) {
    return malformed(`pipeSpawn ${key} must be an absolute path`);
  }
  return value;
}

function parsePipeSpawn(args: JsonObject | undefined): ParseResult<PipeSpawnArguments> {
  const fields = argumentsOf(args);
  const seat = requireStringField(fields, "seat");
  const provider = absoluteField(fields, "provider");
  const workDir = absoluteField(fields, "workDir");
  const extraArgs = stringArrayField(fields, "extraArgs");
  const placement = parseSeatPlacement(fields);
  const classification = parseSeatClassification(fields);
  const adopt = parseAdoption(fields);
  const hostSession = parseHostSession(fields);
  for (const check of [seat, provider, workDir, extraArgs, placement, classification, adopt, hostSession]) {
    if (!check.ok) {
      return check;
    }
  }
  if (
    !(
      seat.ok &&
      provider.ok &&
      workDir.ok &&
      extraArgs.ok &&
      placement.ok &&
      classification.ok &&
      adopt.ok &&
      hostSession.ok
    )
  ) {
    return malformed("invalid pipeSpawn arguments");
  }
  return ok({
    ...placement.value,
    ...classification.value,
    seat: seat.value,
    provider: provider.value,
    workDir: workDir.value,
    extraArgs: extraArgs.value,
    adopt: adopt.value,
    hostSession: hostSession.value,
  });
}

function parsePipeReport(args: JsonObject | undefined): ParseResult<PipeReportArguments> {
  const fields = argumentsOf(args);
  const seat = requireStringField(fields, "seat");
  if (!seat.ok) {
    return seat;
  }
  const token = requireStringField(fields, "token");
  if (!token.ok) {
    return token;
  }
  const event = parsePipeReportEvent(fields);
  if (!event.ok) {
    return event;
  }
  const replacement = optionalGeneration(
    fields.replacement,
    "pipeReport replacement must be a non-negative safe integer",
  );
  if (!replacement.ok) {
    return replacement;
  }
  return ok({
    seat: seat.value,
    token: token.value,
    event: event.value,
    ...(replacement.value !== undefined && { replacement: replacement.value }),
  });
}

function adoptionArgumentsOf(adopt: PipeAdoption): JsonObject {
  let json: JsonObject = { pid: adopt.pid, token: adopt.token };
  if (adopt.scope !== undefined) {
    json = { ...json, scope: adopt.scope };
  }
  if (adopt.replacement !== undefined) {
    json = { ...json, replacement: adopt.replacement };
  }
  if (adopt.conversationSince !== undefined) {
    json = { ...json, conversationSince: adopt.conversationSince };
  }
  return json;
}

/** The arguments `pipeSpawn` is sent with, as `parsePipeSpawn` reads them. */
function pipeSpawnArgumentsOf(args: PipeSpawnArguments): JsonObject {
  let json: JsonObject = {
    seat: args.seat,
    provider: args.provider,
    workDir: args.workDir,
    extraArgs: [...args.extraArgs],
  };
  if (args.group !== undefined) {
    json = { ...json, group: args.group };
  }
  if (args.adopt !== undefined) {
    json = { ...json, adopt: adoptionArgumentsOf(args.adopt) };
  }
  if (args.hostSession !== undefined) {
    // Last, and only when there is one: a daemon built before it reads the rest as it did, and ignores it.
    json = { ...json, hostSession: args.hostSession };
  }
  return { ...json, ...seatClassificationArgumentsOf(args) };
}

function pipeReportArgumentsOf(args: PipeReportArguments): JsonObject {
  const { event } = args;
  let head: JsonObject = { seat: args.seat, token: args.token, event: event.kind };
  if (args.replacement !== undefined) {
    head = { ...head, replacement: args.replacement };
  }
  if (event.kind === "started") {
    return { ...head, pid: event.pid };
  }
  if (event.kind === "replaced") {
    const { pid, conversationSince } = event;
    return { ...head, pid, ...(conversationSince !== undefined && { conversationSince }) };
  }
  if (event.kind === "failed") {
    return { ...head, reason: event.reason };
  }
  if (event.kind === "replacing") {
    return { ...head, ...(event.keepsConversation === true && { keepsConversation: true }) };
  }
  return { ...head, code: event.code ?? null, signal: event.signal ?? null };
}

/**
 * Behind `pipe-seats`. It names the seat it makes, as `spawn` does, and launches nothing itself: the caller does.
 * The host, a role or a seat may call it.
 */
const PIPE_SPAWN_VERB: VerbSpec<PipeSpawnArguments, PipeSpawnResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    launcher: "register",
    mode: "partitioned",
    targetRelations: ["owned-child", "granted"],
  },
  waits: false,
  targetArgument: undefined,
  capability: PIPE_SEATS_CAPABILITY,
  addedCapabilities: [
    { capability: PIPE_SEATS_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
    { capability: PIPE_SWAP_REPORTS_CAPABILITY, place: SWAP_REPORTS_PLACE, optIn: undefined },
    { capability: PIPE_PEER_SOCKET_CAPABILITY, place: PEER_SOCKET_PLACE, optIn: undefined },
  ],
  parseArguments: parsePipeSpawn,
  readResult: readPipeSpawnResult,
};

/** Behind `pipe-seats`: what became of a pipe seat's process, from the caller that runs it. */
const PIPE_REPORT_VERB: VerbSpec<PipeReportArguments, PipeReportResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    launcher: "report",
    mode: "exclusive",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: PIPE_SEATS_CAPABILITY,
  parseArguments: parsePipeReport,
  readResult: readPipeReportResult,
};

export type { PipeReportArguments, PipeReportEvent } from "./verb-pipe-report.ts";
export type { PipeAdoption, PipeSpawnArguments };
export {
  PIPE_PEER_SOCKET_CAPABILITY,
  PIPE_REPORT_VERB,
  PIPE_SEATS_CAPABILITY,
  PIPE_SPAWN_VERB,
  PIPE_SWAP_REPORTS_CAPABILITY,
  parsePipeReport,
  parsePipeSpawn,
  pipeReportArgumentsOf,
  pipeSpawnArgumentsOf,
};
