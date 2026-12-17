import { ISOLATED_SEATS_CAPABILITY } from "./capabilities.ts";
import { isJsonObjectValue, stringArrayField, stringRecordField } from "./field-readers.ts";
import type { IsolatedLaunch, IsolationQuery } from "./isolation.types.ts";
import { readIsolation } from "./isolation-summary.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseSpawnOptions } from "./spawn-options.ts";
import type { VerbShape as IsolationShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseLabelValue } from "./verbs-spawn-labels.ts";

const MAX_NAME = 64;
const MAX_ARG = 32_768;
const MAX_ARGS = 256;
const MAX_TOTAL = 262_144;
const ENV_KEY = /^[A-Za-z_][A-Za-z_0-9]*$/u;
const BAD_NAME = /[:/\p{Cc}\p{Cs}]/u;
const EPISODE = /^seat_[0-9]+$/u;
const SURROGATE = /\p{Cs}/u;
const PROFILE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u;
const RESOURCE = /^res_[a-f0-9]{32}$/u;
const LAUNCH_KEYS = [
  "seat",
  "mode",
  "argv",
  "profile",
  "env",
  "cols",
  "rows",
  "remainOnExit",
  "detached",
  "label",
  "outputLog",
];
const RESERVED_ENV =
  /^(?:(?:HOME|PWD|OLDPWD|PATH|TMPDIR|TEMP|TMP|TERM|COLORTERM|LANG|PTY_SCOPE_ID|__proto__)$|(?:XDG|DBUS|SSH|GPG|SEATD|TORAD|OPENSHELL|LD|DYLD|BASH_FUNC)_)/u;

function isIsolatedEnvKey(key: string): boolean {
  return ENV_KEY.test(key) && !RESERVED_ENV.test(key);
}

function validSeat(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    !BAD_NAME.test(name) &&
    name !== "." &&
    name !== ".." &&
    !EPISODE.test(name) &&
    new TextEncoder().encode(name).length <= MAX_NAME
  );
}

function withinGuestLimits(argv: readonly string[]): boolean {
  const encoder = new TextEncoder();
  let total = 0;
  for (const arg of argv) {
    const { length } = encoder.encode(arg);
    if (length > MAX_ARG) {
      return false;
    }
    total += length;
  }
  return argv.length <= MAX_ARGS && total <= MAX_TOTAL;
}

function isGrid(args: JsonObject): boolean {
  if (args.cols === undefined && args.rows === undefined) {
    return true;
  }
  return [args.cols, args.rows].every(
    (size) => typeof size === "number" && Number.isSafeInteger(size) && size > 0,
  );
}

function environment(args: JsonObject): ParseResult<Readonly<Record<string, string>>> {
  if (
    args.env !== undefined &&
    (!isJsonObjectValue(args.env) || Object.keys(args.env).some((key) => !isIsolatedEnvKey(key)))
  ) {
    return malformed("invalid or reserved isolated environment key");
  }
  const env = stringRecordField(args, "env");
  if (!env.ok || Object.values(env.value).some((value) => value.includes("\0"))) {
    return malformed("invalid isolated env");
  }
  return env;
}
function details(
  args: JsonObject,
  argv: readonly string[],
): ParseResult<Pick<IsolatedLaunch, "mode" | "profile" | "env" | "label">> {
  const { mode, profile, label } = args;
  if (mode === "openshell") {
    if (
      typeof profile !== "string" ||
      !PROFILE.test(profile) ||
      args.env !== undefined ||
      !withinGuestLimits(argv)
    ) {
      return malformed("openshell requires a named profile, bounded argv and no env");
    }
  } else if (mode !== "ephemeral" || profile !== undefined) {
    return malformed("expected ephemeral without profile or openshell");
  }
  const env = environment(args);
  if (!env.ok) {
    return env;
  }
  if (
    label !== undefined &&
    (typeof label !== "string" || !parseLabelValue("label", label).ok || SURROGATE.test(label))
  ) {
    return malformed("invalid label");
  }

  const fields: { profile?: string; label?: string } = {};
  if (profile !== undefined) {
    fields.profile = profile;
  }
  if (label !== undefined) {
    fields.label = label;
  }
  return ok({ mode, env: env.value, ...fields });
}
function parseSpawnIsolated(args: JsonObject = {}): ParseResult<IsolatedLaunch> {
  const { seat } = args;
  if (
    !(isGrid(args) && validSeat(seat)) ||
    Object.keys(args).some((key) => !LAUNCH_KEYS.includes(key) || args[key] === null)
  ) {
    return malformed("invalid isolated seat or field");
  }
  const argv = stringArrayField(args, "argv");
  if (
    !argv.ok ||
    argv.value[0] === undefined ||
    argv.value[0] === "" ||
    argv.value.some((arg) => arg.includes("\0") || SURROGATE.test(arg))
  ) {
    return malformed("expected literal argv with a program");
  }
  const extras = details(args, argv.value);
  if (!extras.ok) {
    return extras;
  }
  const options = parseSpawnOptions(args);
  if (!options.ok) {
    return options;
  }
  return ok({
    ...options.value,
    seat,
    argv: argv.value,
    ...extras.value,
  });
}

function parseIsolationQuery(args: JsonObject = {}): ParseResult<IsolationQuery> {
  const { seat, resourceId } = args;
  if (Object.keys(args).length === 0) {
    return ok({});
  }
  if (Object.keys(args).length === 1) {
    if (validSeat(seat)) {
      return ok({ seat });
    }
    if (typeof resourceId === "string" && RESOURCE.test(resourceId)) {
      return ok({ resourceId });
    }
  }
  return malformed("expected seat or resourceId");
}

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly spawnIsolated: IsolationShape<IsolatedLaunch, JsonObject>;
    readonly isolationStatus: IsolationShape<IsolationQuery, JsonObject>;
    readonly isolationReconcile: IsolationShape<IsolationQuery, JsonObject>;
  }
}

function parseReconcile(args: JsonObject = {}): ParseResult<IsolationQuery> {
  if (args.seat !== undefined) {
    return malformed("reconcile only accepts resourceId");
  }
  return parseIsolationQuery(args);
}

function isSummary(value: JsonValue | undefined): value is JsonObject {
  return readIsolation(value) !== undefined;
}
function validResources(rows: readonly JsonValue[]): boolean {
  return rows.every(
    (row) => isSummary(row) && typeof row.launchSeat === "string" && typeof row.lifecycleState === "string",
  );
}
function readResources(result: JsonValue): ParseResult<JsonObject> {
  if (isJsonObjectValue(result) && Array.isArray(result.resources) && validResources(result.resources)) {
    return ok(result);
  }
  return malformed("invalid resource reply");
}

const hostOnly = {
  verbClass: "reserved",
  targetArgument: undefined,
  capability: ISOLATED_SEATS_CAPABILITY,
} as const;
const ISOLATED_SPAWN: VerbSpec<IsolatedLaunch, JsonObject> = {
  ...hostOnly,
  addedCapabilities: [{ capability: ISOLATED_SEATS_CAPABILITY, place: 47, optIn: undefined }],
  parseArguments: parseSpawnIsolated,
  readResult(result: JsonValue): ParseResult<JsonObject> {
    if (
      isJsonObjectValue(result) &&
      typeof result.pid === "number" &&
      validSeat(result.seat) &&
      isSummary(result.isolation) &&
      result.resourceId === result.isolation.resourceId
    ) {
      return ok(result);
    }
    return malformed("invalid isolated spawn reply");
  },
};
const ISOLATION_STATUS: VerbSpec<IsolationQuery, JsonObject> = {
  ...hostOnly,
  parseArguments: parseIsolationQuery,
  readResult: readResources,
};
const ISOLATION_RECONCILE: VerbSpec<IsolationQuery, JsonObject> = {
  ...hostOnly,
  parseArguments: parseReconcile,
  readResult: readResources,
};
/** The three isolated-seat verbs, as the verb table holds them. */
const ISOLATION_VERBS: {
  readonly spawnIsolated: VerbSpec<IsolatedLaunch, JsonObject>;
  readonly isolationStatus: VerbSpec<IsolationQuery, JsonObject>;
  readonly isolationReconcile: VerbSpec<IsolationQuery, JsonObject>;
} = {
  spawnIsolated: ISOLATED_SPAWN,
  isolationStatus: ISOLATION_STATUS,
  isolationReconcile: ISOLATION_RECONCILE,
};

export {
  ISOLATED_SPAWN,
  ISOLATION_RECONCILE,
  ISOLATION_STATUS,
  ISOLATION_VERBS,
  isIsolatedEnvKey,
  parseIsolationQuery,
  parseReconcile,
  parseSpawnIsolated,
};
