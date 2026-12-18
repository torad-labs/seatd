import { rawField, strictOptionalStringArrayField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { parseOutputLogLimit, parseOutputLogPath } from "./output-log-path.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/** An environment variable's name, as a shell would take it. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** The options as they are built, before they are handed over read-only. */
interface SpawnOptionsDraft {
  initialGrid?: RawInitialGrid;
  unsetEnv?: readonly string[];
  shouldRemainOnExit?: boolean;
  outputLog?: string;
  outputLogMaxBytes?: number;
}

function parseUnsetEnv(args: JsonObject): ParseResult<readonly string[] | undefined> {
  const names = strictOptionalStringArrayField(args, "unsetEnv");
  if (!names.ok || names.value === undefined) {
    return names;
  }
  if (names.value.length > MAX_UNSET_ENV) {
    return malformed(`unsetEnv names ${names.value.length} variables, more than ${MAX_UNSET_ENV}`);
  }
  const invalid = names.value.find((name) => !ENV_NAME.test(name));
  if (invalid !== undefined) {
    return malformed(`unsetEnv holds ${JSON.stringify(invalid)}, which is not a variable name`);
  }
  return ok(names.value);
}

function parseFlag(args: JsonObject, name: string): ParseResult<boolean | undefined> {
  const value = rawField(args, name);
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value !== "boolean") {
    return malformed(`${name} must be a boolean`);
  }
  return ok(value);
}

/** Wire-supplied dimensions pass through the daemon's canonical grid validator before admission. */
export interface RawInitialGrid {
  readonly cols: JsonValue | undefined;
  readonly rows: JsonValue | undefined;
}

/**
 * Offered when `spawn` reads `unsetEnv`, `remainOnExit` and `outputLog`, and the daemon serves `respawn`. A
 * daemon without it ignores the three fields, so a client sends them only once the hello lists this.
 */
export const SPAWN_OPTIONS_CAPABILITY = "spawn-options";
/** The PTY and screen are born at the caller's explicit cols and rows, before any process output. */
export const SPAWN_GRID_CAPABILITY = "spawn-grid";
/**
 * Offered when `spawn` and `respawn` accept `detached`. It is kept for compatibility and changes nothing: a seat's
 * life never depends on the connection that spawned it. A seat ends when its program ends or someone stops it; after
 * its caller's connection closes it stays an ordinary live seat, its episode open, and the next daemon takes it over
 * where a terminal holder keeps the seats; without one a daemon restart ends them, as it ends every terminal seat.
 */
export const SPAWN_DETACHED_CAPABILITY = "spawn-detached";

/** The most names one spawn may unset. */
export const MAX_UNSET_ENV = 64;

/**
 * What a spawn or a respawn may ask beyond protocol 1's fields, each present only when sent: the daemon keeps
 * what a seat was spawned with, and a respawn changes only what it names.
 */
export interface SpawnOptions {
  /** Explicit wire cols and rows, or no override when both fields are omitted. */
  readonly initialGrid?: RawInitialGrid;
  /** Names the seat's environment goes without, whatever the env sent or a respawned seat had. */
  readonly unsetEnv?: readonly string[];
  /** The seat stays, its screen readable, once its process exits, until it is killed or respawned. */
  readonly shouldRemainOnExit?: boolean;
  /** An absolute file every byte the seat's process writes is appended to, from its first. */
  readonly outputLog?: string;
  /** The largest retained diagnostic prefix, counting bytes already in outputLog. */
  readonly outputLogMaxBytes?: number;
}

/** The options as sent; one not sent is left out of the result, never set to undefined. */
export function parseSpawnOptions(args: JsonObject): ParseResult<SpawnOptions> {
  const unsetEnv = parseUnsetEnv(args);
  if (!unsetEnv.ok) {
    return unsetEnv;
  }
  const remainOnExit = parseFlag(args, "remainOnExit");
  if (!remainOnExit.ok) {
    return remainOnExit;
  }
  // Accepted for compatibility and kept nowhere: every seat outlives the connection that spawned it.
  const detached = parseFlag(args, "detached");
  if (!detached.ok) {
    return detached;
  }
  const outputLog = parseOutputLogPath(rawField(args, "outputLog"));
  if (!outputLog.ok) {
    return outputLog;
  }
  const limit = parseOutputLogLimit(rawField(args, "outputLogMaxBytes"), outputLog.value);
  if (!limit.ok) {
    return limit;
  }
  const options: SpawnOptionsDraft = {};
  const cols = rawField(args, "cols");
  const rows = rawField(args, "rows");
  if (cols !== undefined || rows !== undefined) {
    options.initialGrid = { cols, rows };
  }
  if (limit.value !== undefined) {
    options.outputLogMaxBytes = limit.value;
  }
  if (unsetEnv.value !== undefined) {
    options.unsetEnv = unsetEnv.value;
  }
  if (remainOnExit.value !== undefined) {
    options.shouldRemainOnExit = remainOnExit.value;
  }
  if (outputLog.value !== undefined) {
    options.outputLog = outputLog.value;
  }
  return ok(options);
}
