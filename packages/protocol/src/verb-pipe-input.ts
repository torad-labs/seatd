import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { pipeControlCommandJson, readPipeControlCommand } from "./pipe-control-commands.ts";
import {
  type PipeControlCapability,
  type PipeControlCommand,
  type PipeControlOutcome,
  parseCapabilities,
  parsePipeControlOutcome,
  pipeControlOutcomeJson,
} from "./pipe-control-wire.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireString } from "./result-field-readers.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `pipeInput` (docs/architecture.md): a pipe seat's launcher, which carries its caller's input to the program, asks for
 * the next line the daemon has for the program to read, and says which line it wrote last. The daemon answers with a
 * line once one is there, or with none after a while, so the call is made again; it never answers twice with a line
 * the launcher said it wrote. Claude Desktop's sessions take a person's own turn this way, as one line between the
 * lines Desktop writes.
 */

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly pipeInput: VerbShape<PipeInputArguments, PipeInputResult>;
  }
}

const CAPABILITY_PLACE = 38;
const PIPE_INPUT_CAPABILITY = "pipe-input";
/** The daemon answers a held ask at once when a seat the launcher's program started begins, changes activity or ends. */
const CHILD_SEATS_CHANGED_CAPABILITY = "pipe-child-seats-changed";
const CHILD_SEATS_CHANGED_PLACE = 56;

/** Child identity is independent of the optional UUID-cancel capability. Absent fields support older launchers. */
interface PipeTarget {
  readonly childId?: string | undefined;
  readonly cancelScope?: string | undefined;
}

interface PipeInputArguments extends PipeTarget {
  readonly seat: string;
  /** The seat's token, as `pipeSpawn` answered it: only the seat's own launcher takes its lines. */
  readonly token: string;
  /** The id of the line the launcher wrote to the program since its last call, if it wrote one. */
  readonly written: string | undefined;
  /** The id of a line the launcher was handed and wrote nothing of, as when the program's input closed first. */
  readonly unwritten?: string | undefined;
  /**
   * Why the launcher wrote nothing of `unwritten` when its program's input was still open, such as a clear typed in the
   * session that must run first: the daemon tells the line's sender this. Absent, the input closed first, or the
   * program the line was pinned to was replaced first, and then this call names another child.
   */
  readonly unwrittenReason?: string | undefined;
  /** Optional control capabilities this launcher supports (omitted by older launchers). */
  readonly capabilities?: readonly PipeControlCapability[] | undefined;
  /** Optional outcome of a prior control command executed by the launcher. */
  readonly controlResult?: PipeControlOutcome | undefined;
  /** The uuid of a message seatd sent, which the program has just said it began. */
  readonly begunMessage?: string | undefined;
  /** True when this call only reports (`controlResult`, `begunMessage`) without polling for a line or command. */
  readonly isControlReport?: true | undefined;
  /** The replacement generation the launcher's ask belongs to; absent from older launchers. */
  readonly replacement?: number | undefined;
}

/** A line for the program, without its newline, and the id the launcher reports once it wrote it. */
interface PipeLine {
  readonly id: string;
  readonly line: string;
  /** This line belongs to the child that was active when the launcher asked. */
  readonly isPinned?: true | undefined;
}

/** The next line or control command, or neither when the daemon had none before it answered. */
interface PipeInputResult {
  readonly next: PipeLine | undefined;
  readonly control?: PipeControlCommand | undefined;
  /** A seat the program started began, changed activity or ended since the launcher last heard of one. */
  readonly childSeatsChanged?: true | undefined;
}

function parsePipeTarget(fields: JsonObject): ParseResult<PipeTarget> {
  const { childId, cancelScope } = fields;
  if (childId !== undefined && (typeof childId !== "string" || childId.length === 0)) {
    return malformed("pipeInput childId must name the child");
  }
  if (cancelScope !== undefined && (typeof cancelScope !== "string" || cancelScope.length === 0)) {
    return malformed("pipeInput cancelScope must name the input generation");
  }
  return ok({
    ...(childId !== undefined && { childId }),
    ...(cancelScope !== undefined && { cancelScope }),
  });
}

function parseControlFields(
  fields: JsonObject,
): ParseResult<
  Pick<PipeInputArguments, "capabilities" | "controlResult" | "begunMessage" | "isControlReport">
> {
  const capabilities = parseCapabilities(fields.capabilities);
  if (!capabilities.ok) {
    return capabilities;
  }
  const controlResult = parsePipeControlOutcome(fields.controlResult);
  if (!controlResult.ok) {
    return controlResult;
  }
  const { begunMessage } = fields;
  if (begunMessage !== undefined && (typeof begunMessage !== "string" || begunMessage.length === 0)) {
    return malformed("pipeInput begunMessage must name a message");
  }
  if (fields.isControlReport !== undefined && fields.isControlReport !== true) {
    return malformed("pipeInput isControlReport must be true when present");
  }
  return ok({
    ...(capabilities.value !== undefined && { capabilities: capabilities.value }),
    ...(controlResult.value !== undefined && { controlResult: controlResult.value }),
    ...(begunMessage !== undefined && { begunMessage }),
    ...(fields.isControlReport === true && { isControlReport: true }),
  });
}

function parseReplacement(fields: JsonObject): ParseResult<number | undefined> {
  const value = fields.replacement;
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return malformed("pipeInput replacement must be a non-negative safe integer");
  }
  return ok(value);
}

function parsePipeInput(args: JsonObject | undefined): ParseResult<PipeInputArguments> {
  const fields = argumentsOf(args);
  const seat = requireStringField(fields, "seat");
  if (!seat.ok) {
    return seat;
  }
  const token = requireStringField(fields, "token");
  if (!token.ok) {
    return token;
  }
  const { written, unwritten, unwrittenReason } = fields;
  if (written !== undefined && written !== null && typeof written !== "string") {
    return malformed("pipeInput written must be the id of a line");
  }
  if (unwritten !== undefined && unwritten !== null && typeof unwritten !== "string") {
    return malformed("pipeInput unwritten must be the id of a line");
  }
  if (unwrittenReason !== undefined && unwrittenReason !== null && typeof unwrittenReason !== "string") {
    return malformed("pipeInput unwrittenReason must be words");
  }
  const target = parsePipeTarget(fields);
  if (!target.ok) {
    return target;
  }
  const control = parseControlFields(fields);
  if (!control.ok) {
    return control;
  }
  const replacement = parseReplacement(fields);
  if (!replacement.ok) {
    return replacement;
  }
  return ok({
    seat: seat.value,
    token: token.value,
    written: written ?? undefined,
    unwritten: unwritten ?? undefined,
    ...(typeof unwrittenReason === "string" && { unwrittenReason }),
    ...target.value,
    ...control.value,
    ...(replacement.value !== undefined && { replacement: replacement.value }),
  });
}

/** The arguments `pipeInput` is sent with, as `parsePipeInput` reads them. */
function pipeInputArgumentsOf(args: PipeInputArguments): JsonObject {
  let json: JsonObject = { seat: args.seat, token: args.token };
  if (args.written !== undefined) {
    json = { ...json, written: args.written };
  }
  if (args.unwritten !== undefined) {
    json = { ...json, unwritten: args.unwritten };
  }
  if (args.unwrittenReason !== undefined) {
    json = { ...json, unwrittenReason: args.unwrittenReason };
  }
  if (args.childId !== undefined) {
    json = { ...json, childId: args.childId };
  }
  if (args.cancelScope !== undefined) {
    json = { ...json, cancelScope: args.cancelScope };
  }
  if (args.capabilities !== undefined) {
    json = { ...json, capabilities: [...args.capabilities] };
  }
  if (args.controlResult !== undefined) {
    json = { ...json, controlResult: pipeControlOutcomeJson(args.controlResult) };
  }
  if (args.begunMessage !== undefined) {
    json = { ...json, begunMessage: args.begunMessage };
  }
  if (args.isControlReport === true) {
    json = { ...json, isControlReport: true };
  }
  if (args.replacement !== undefined) {
    json = { ...json, replacement: args.replacement };
  }
  return json;
}

function readPipeInputResult(result: JsonValue): ParseResult<PipeInputResult> {
  const fields = objectOf(result);
  if (!fields.ok) {
    return fields;
  }
  let control: PipeControlCommand | undefined;
  if (fields.value.control !== undefined) {
    const parsedControl = readPipeControlCommand(fields.value.control);
    if (!parsedControl.ok) {
      return parsedControl;
    }
    control = parsedControl.value;
  }
  const { childSeatsChanged } = fields.value;
  if (childSeatsChanged !== undefined && childSeatsChanged !== true) {
    return malformed("pipeInput childSeatsChanged must be true when present");
  }
  const extras = {
    ...(control !== undefined && { control }),
    ...(childSeatsChanged === true && { childSeatsChanged }),
  };
  if (fields.value.id === undefined) {
    return ok({ next: undefined, ...extras });
  }
  const id = requireString(fields.value, "id");
  if (!id.ok) {
    return id;
  }
  const line = requireString(fields.value, "line");
  if (!line.ok) {
    return line;
  }
  if (line.value.includes("\n")) {
    return malformed("pipeInput line must be one line");
  }
  if (fields.value.isPinned !== undefined && fields.value.isPinned !== true) {
    return malformed("pipeInput isPinned must be true when present");
  }
  const next: PipeLine = {
    id: id.value,
    line: line.value,
    ...(fields.value.isPinned === true && { isPinned: true }),
  };
  return ok({ next, ...extras });
}

/** What the daemon answers `pipeInput` with, as `readPipeInputResult` reads it. */
function pipeInputResultOf(result: PipeInputResult): JsonObject {
  let control: JsonObject = {};
  if (result.control !== undefined) {
    control = { control: pipeControlCommandJson(result.control) };
  }
  if (result.childSeatsChanged === true) {
    control = { ...control, childSeatsChanged: true };
  }
  if (result.next === undefined) {
    return control;
  }
  const { id, line, isPinned } = result.next;
  return { id, line, ...(isPinned === true && { isPinned: true }), ...control };
}

/** Behind `pipe-input`: the seat's own launcher alone takes its lines, by the seat's token. */
const PIPE_INPUT_VERB: VerbSpec<PipeInputArguments, PipeInputResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    launcher: "input",
    mode: "exclusive",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: PIPE_INPUT_CAPABILITY,
  addedCapabilities: [
    { capability: PIPE_INPUT_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
    { capability: CHILD_SEATS_CHANGED_CAPABILITY, place: CHILD_SEATS_CHANGED_PLACE, optIn: undefined },
  ],
  parseArguments: parsePipeInput,
  readResult: readPipeInputResult,
};

export type { PipeInputArguments, PipeInputResult, PipeLine };
export {
  CHILD_SEATS_CHANGED_CAPABILITY,
  PIPE_INPUT_CAPABILITY,
  PIPE_INPUT_VERB,
  parsePipeInput,
  pipeInputArgumentsOf,
  pipeInputResultOf,
  readPipeInputResult,
};
