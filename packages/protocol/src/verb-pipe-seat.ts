import {
  argumentsOf,
  isJsonObjectValue,
  rawField,
  requireStringField,
  stringArrayField,
} from "./field-readers.ts";
import { parseHostSession } from "./host-session.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseSeatPlacement, type SeatPlacement } from "./seat-placement.ts";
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
const MAX_REASON_LENGTH = 1024;
const MAX_EXIT_CODE = 255;

/**
 * A process its caller already runs, registered again after a restart of the daemon took its seat, or after the
 * caller lost its connection to a daemon that still runs it as a seat called by a new name.
 */
interface PipeAdoption {
  readonly pid: number;
  readonly scope: string | undefined;
  readonly token: string;
}

interface PipeSpawnArguments extends SeatPlacement {
  readonly seat: string;
  readonly provider: string;
  readonly workDir: string;
  readonly extraArgs: readonly string[];
  readonly adopt: PipeAdoption | undefined;
  /** Claude Desktop's `local_<uuid>` id from `CLAUDE_CODE_HOST_SESSION_ID`; undefined if not from Desktop. */
  readonly hostSession: string | undefined;
}

type PipeReportEvent =
  | { readonly kind: "started"; readonly pid: number }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "exited"; readonly code: number | undefined; readonly signal: string | undefined }
  | { readonly kind: "replacing" }
  | { readonly kind: "replaced"; readonly pid: number };

interface PipeReportArguments {
  readonly seat: string;
  readonly token: string;
  readonly event: PipeReportEvent;
}

/** A seat's token as the daemon mints it: 32 random bytes in lowercase hex. */
const SEAT_TOKEN = /^[0-9a-f]{64}$/u;

function isPid(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A string field that may be left out or null, and is refused as anything else. */
function optionalString(value: JsonValue | undefined, refusal: string): ParseResult<string | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "string") {
    return malformed(refusal);
  }
  return ok(value);
}

function parseAdoption(args: JsonObject): ParseResult<PipeAdoption | undefined> {
  const raw = rawField(args, "adopt");
  if (raw === undefined || raw === null) {
    return ok(undefined);
  }
  if (!isJsonObjectValue(raw)) {
    return malformed("adopt must be an object");
  }
  const { pid } = raw;
  if (!isPid(pid)) {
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
  return ok({ pid, scope: scope.value, token: token.value });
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
  const adopt = parseAdoption(fields);
  const hostSession = parseHostSession(fields);
  for (const check of [seat, provider, workDir, extraArgs, placement, adopt, hostSession]) {
    if (!check.ok) {
      return check;
    }
  }
  if (!(seat.ok && provider.ok && workDir.ok && extraArgs.ok && placement.ok && adopt.ok && hostSession.ok)) {
    return malformed("invalid pipeSpawn arguments");
  }
  return ok({
    ...placement.value,
    seat: seat.value,
    provider: provider.value,
    workDir: workDir.value,
    extraArgs: extraArgs.value,
    adopt: adopt.value,
    hostSession: hostSession.value,
  });
}

function parseExitCode(value: JsonValue | undefined): ParseResult<number | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_EXIT_CODE) {
    return malformed(`pipeReport code must be an integer from 0 to ${MAX_EXIT_CODE}`);
  }
  return ok(value);
}

function parseExited(fields: JsonObject): ParseResult<PipeReportEvent> {
  const code = parseExitCode(fields.code);
  if (!code.ok) {
    return code;
  }
  const signal = optionalString(fields.signal, "pipeReport signal must be a signal's name");
  if (!signal.ok) {
    return signal;
  }
  return ok({ kind: "exited", code: code.value, signal: signal.value });
}

function parseEvent(fields: JsonObject): ParseResult<PipeReportEvent> {
  const event = requireStringField(fields, "event");
  if (!event.ok) {
    return event;
  }
  if (event.value === "started" || event.value === "replaced") {
    const { pid } = fields;
    if (!isPid(pid)) {
      return malformed(`pipeReport ${event.value} needs a positive safe integer pid`);
    }
    return ok({ kind: event.value, pid });
  }
  if (event.value === "failed") {
    const reason = requireStringField(fields, "reason");
    if (!reason.ok) {
      return reason;
    }
    return ok({ kind: "failed", reason: reason.value.slice(0, MAX_REASON_LENGTH) });
  }
  if (event.value === "exited") {
    return parseExited(fields);
  }
  if (event.value === "replacing") {
    return ok({ kind: "replacing" });
  }
  return malformed(`unknown pipeReport event: ${event.value}`);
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
  const event = parseEvent(fields);
  if (!event.ok) {
    return event;
  }
  return ok({ seat: seat.value, token: token.value, event: event.value });
}

function adoptionArgumentsOf(adopt: PipeAdoption): JsonObject {
  const json: JsonObject = { pid: adopt.pid, token: adopt.token };
  if (adopt.scope === undefined) {
    return json;
  }
  return { ...json, scope: adopt.scope };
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
  return json;
}

/** The arguments `pipeReport` is sent with, as `parsePipeReport` reads them. */
function pipeReportArgumentsOf(args: PipeReportArguments): JsonObject {
  const { event } = args;
  const head: JsonObject = { seat: args.seat, token: args.token, event: event.kind };
  if (event.kind === "started" || event.kind === "replaced") {
    return { ...head, pid: event.pid };
  }
  if (event.kind === "failed") {
    return { ...head, reason: event.reason };
  }
  if (event.kind === "replacing") {
    return head;
  }
  return { ...head, code: event.code ?? null, signal: event.signal ?? null };
}

/**
 * Behind `pipe-seats`. It names the seat it makes, as `spawn` does, and launches nothing itself: the caller does.
 * The host, a role or a seat may call it.
 */
const PIPE_SPAWN_VERB: VerbSpec<PipeSpawnArguments, PipeSpawnResult> = {
  access: { callers: "everyone", attach: "never", web: "control" },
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
  access: { callers: "everyone", attach: "never", web: "control" },
  waits: false,
  targetArgument: "seat",
  capability: PIPE_SEATS_CAPABILITY,
  parseArguments: parsePipeReport,
  readResult: readPipeReportResult,
};

export type { PipeAdoption, PipeReportArguments, PipeReportEvent, PipeSpawnArguments };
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
