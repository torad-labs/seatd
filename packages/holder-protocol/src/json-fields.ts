import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import type { HolderExit } from "./holder-messages.types.ts";
import { type HolderSignal, isHolderSignal, MAX_GRID_EXTENT, MAX_TERMINAL_ID } from "./holder-protocol.ts";

/*
 * One control frame's JSON object, read field by field. A scope keeps its first failure, and each read after it
 * answers a placeholder, so a message reader reads every field and asks once, at the end, whether they held. A
 * field the reader does not ask for is ignored.
 */

interface FailureSink {
  reason: string | undefined;
}

const textDecoder = new TextDecoder("utf-8", { fatal: true });
const EMPTY_OBJECT: JsonObject = Object.freeze({});
const NO_TEXTS: readonly string[] = Object.freeze([]);
const NO_TEXT_RECORD: Readonly<Record<string, string>> = Object.freeze({});
const NO_BYTES = new Uint8Array(0);

function _isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function _isIntegerIn(value: JsonValue | undefined, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function _isText(value: JsonValue | undefined): value is string {
  return typeof value === "string";
}

function _isTextList(value: JsonValue | undefined): value is readonly string[] {
  return Array.isArray(value) && value.every(_isText);
}

function _isTextRecord(value: JsonValue | undefined): value is Readonly<Record<string, string>> {
  return _isObject(value) && Object.values(value).every(_isText);
}

function _decodeText(payload: Uint8Array): string | undefined {
  try {
    return textDecoder.decode(payload);
  } catch (error) {
    if (error instanceof TypeError) {
      return undefined;
    }
    throw error;
  }
}

function _parseJson(source: string): JsonValue | undefined {
  try {
    // JSON.parse yields exactly the JSON value space, which is what JsonValue names.
    const parsed: JsonValue = JSON.parse(source);
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

function _decodeBase64(encoded: string): Uint8Array | undefined {
  try {
    return Uint8Array.fromBase64(encoded);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

function _label(scope: FieldScope, name: string): string {
  return `${scope.path}${name}`;
}

function _integerIn(scope: FieldScope, name: string, min: number, max: number): number {
  const value = scope.fields[name];
  if (_isIntegerIn(value, min, max)) {
    return value;
  }
  refuse(scope, `${_label(scope, name)} is an integer from ${min} to ${max}`);
  return min;
}

/** The fields of one JSON object, and where its first failure is kept. */
export interface FieldScope {
  readonly fields: JsonObject;
  readonly sink: FailureSink;
  /** The names that lead to this object, for a failure's reason: empty at the top, `holder.` inside `holder`. */
  readonly path: string;
}

/** A control frame's payload as a scope, or why it is not a UTF-8 JSON object. */
export function openObject(payload: Uint8Array): Result<FieldScope, string> {
  const decoded = _decodeText(payload);
  if (decoded === undefined) {
    return err("the payload is not UTF-8");
  }
  const parsed = _parseJson(decoded);
  if (!_isObject(parsed)) {
    return err("the payload is not a JSON object");
  }
  return ok({ fields: parsed, sink: { reason: undefined }, path: "" });
}

/** The first failure any read in this scope, or in one nested in it, recorded. */
export function failureOf(scope: FieldScope): string | undefined {
  return scope.sink.reason;
}

/** Records a failure no single field's type shows, such as an empty argv. The first one is kept. */
export function refuse(scope: FieldScope, reason: string): void {
  scope.sink.reason ??= reason;
}

/** `id`: a terminal id, from 1 to `MAX_TERMINAL_ID`. */
export function terminalId(scope: FieldScope): number {
  return _integerIn(scope, "id", 1, MAX_TERMINAL_ID);
}

/** Columns or rows: from 1 to `MAX_GRID_EXTENT`. */
export function extent(scope: FieldScope, name: string): number {
  return _integerIn(scope, name, 1, MAX_GRID_EXTENT);
}

/** An offset, a request number, a pid, a byte count or a time in ms: a non-negative safe integer. */
export function count(scope: FieldScope, name: string): number {
  return _integerIn(scope, name, 0, Number.MAX_SAFE_INTEGER);
}

/** Any safe integer. */
export function integer(scope: FieldScope, name: string): number {
  return _integerIn(scope, name, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
}

export function text(scope: FieldScope, name: string): string {
  const value = scope.fields[name];
  if (_isText(value)) {
    return value;
  }
  refuse(scope, `${_label(scope, name)} is a string`);
  return "";
}

export function texts(scope: FieldScope, name: string): readonly string[] {
  const value = scope.fields[name];
  if (_isTextList(value)) {
    return value;
  }
  refuse(scope, `${_label(scope, name)} is an array of strings`);
  return NO_TEXTS;
}

/** An object whose every value is a string, such as an environment. */
export function textRecord(scope: FieldScope, name: string): Readonly<Record<string, string>> {
  const value = scope.fields[name];
  if (_isTextRecord(value)) {
    return value;
  }
  refuse(scope, `${_label(scope, name)} is an object of strings`);
  return NO_TEXT_RECORD;
}

export function flag(scope: FieldScope, name: string): boolean {
  const value = scope.fields[name];
  if (typeof value === "boolean") {
    return value;
  }
  refuse(scope, `${_label(scope, name)} is a boolean`);
  return false;
}

/** Any JSON value, `null` included. Only a missing field fails. */
export function anyJson(scope: FieldScope, name: string): JsonValue {
  const value = scope.fields[name];
  if (value === undefined) {
    refuse(scope, `${_label(scope, name)} is missing`);
    return null;
  }
  return value;
}

/** One of the signals the `signal` verb may send. */
export function signalName(scope: FieldScope, name: string): HolderSignal {
  const value = text(scope, name);
  if (isHolderSignal(value)) {
    return value;
  }
  refuse(scope, `${_label(scope, name)} is one of the signals the signal verb sends`);
  return "SIGTERM";
}

/** Base64 bytes. */
export function base64Bytes(scope: FieldScope, name: string): Uint8Array {
  const bytes = _decodeBase64(text(scope, name));
  if (bytes !== undefined) {
    return bytes;
  }
  refuse(scope, `${_label(scope, name)} is base64`);
  return NO_BYTES;
}

/** `code` and `signal`, each a value or `null`, as an exit. */
export function exitOf(scope: FieldScope): HolderExit {
  const { code, signal } = scope.fields;
  let exitCode: number | undefined;
  if (_isIntegerIn(code, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)) {
    exitCode = code;
  } else if (code !== null) {
    refuse(scope, `${_label(scope, "code")} is an integer or null`);
  }
  let exitSignal: string | undefined;
  if (_isText(signal)) {
    exitSignal = signal;
  } else if (signal !== null) {
    refuse(scope, `${_label(scope, "signal")} is a string or null`);
  }
  return { code: exitCode, signal: exitSignal };
}

/** The object under `name`, as a scope that shares this one's failure. */
export function nested(scope: FieldScope, name: string): FieldScope {
  const value = scope.fields[name];
  const path = `${_label(scope, name)}.`;
  if (_isObject(value)) {
    return { fields: value, sink: scope.sink, path };
  }
  refuse(scope, `${_label(scope, name)} is an object`);
  return { fields: EMPTY_OBJECT, sink: scope.sink, path };
}

/** The object under `name`, or undefined when the field is missing or `null`. */
export function optionalNested(scope: FieldScope, name: string): FieldScope | undefined {
  const value = scope.fields[name];
  if (value === undefined || value === null) {
    return undefined;
  }
  return nested(scope, name);
}
