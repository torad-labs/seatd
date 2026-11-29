import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireString } from "./result-field-readers.ts";
import type { VerbSpec } from "./verb-spec.ts";

/**
 * `pipeInput` (32-pipe-seats.md): a pipe seat's launcher, which carries its caller's input to the program, asks for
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
}

/** A line for the program, without its newline, and the id the launcher reports once it wrote it. */
interface PipeLine {
  readonly id: string;
  readonly line: string;
  /** This line belongs to the child that was active when the launcher asked. */
  readonly isPinned?: true | undefined;
}

/** The next line, or none when the daemon had none to give before it answered. */
interface PipeInputResult {
  readonly next: PipeLine | undefined;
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
  const { written, unwritten } = fields;
  if (written !== undefined && written !== null && typeof written !== "string") {
    return malformed("pipeInput written must be the id of a line");
  }
  if (unwritten !== undefined && unwritten !== null && typeof unwritten !== "string") {
    return malformed("pipeInput unwritten must be the id of a line");
  }
  const target = parsePipeTarget(fields);
  if (!target.ok) {
    return target;
  }
  return ok({
    seat: seat.value,
    token: token.value,
    written: written ?? undefined,
    unwritten: unwritten ?? undefined,
    ...target.value,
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
  if (args.childId !== undefined) {
    json = { ...json, childId: args.childId };
  }
  if (args.cancelScope !== undefined) {
    json = { ...json, cancelScope: args.cancelScope };
  }
  return json;
}

function readPipeInputResult(result: JsonValue): ParseResult<PipeInputResult> {
  const fields = objectOf(result);
  if (!fields.ok) {
    return fields;
  }
  if (fields.value.id === undefined) {
    return ok({ next: undefined });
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
  return ok({ next });
}

/** What the daemon answers `pipeInput` with, as `readPipeInputResult` reads it. */
function pipeInputResultOf(result: PipeInputResult): JsonObject {
  if (result.next === undefined) {
    return {};
  }
  const { id, line, isPinned } = result.next;
  return { id, line, ...(isPinned === true && { isPinned: true }) };
}

/** Behind `pipe-input`: the seat's own launcher alone takes its lines, by the seat's token. */
const PIPE_INPUT_VERB: VerbSpec<PipeInputArguments, PipeInputResult> = {
  verbClass: "reserved",
  targetArgument: "seat",
  capability: PIPE_INPUT_CAPABILITY,
  addedCapabilities: [{ capability: PIPE_INPUT_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parsePipeInput,
  readResult: readPipeInputResult,
};

export type { PipeInputArguments, PipeInputResult, PipeLine };
export {
  PIPE_INPUT_CAPABILITY,
  PIPE_INPUT_VERB,
  parsePipeInput,
  pipeInputArgumentsOf,
  pipeInputResultOf,
  readPipeInputResult,
};
