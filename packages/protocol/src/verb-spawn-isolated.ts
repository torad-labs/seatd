import { ISOLATED_SEATS_CAPABILITY } from "./capabilities.ts";
import { isJsonObjectValue, stringArrayField, stringRecordField } from "./field-readers.ts";
import { seatReference } from "./fleet-fields.ts";
import type { IsolatedLaunch, IsolationQuery } from "./isolation.types.ts";
import { ISOLATION_RESOURCE_ID, readIsolation } from "./isolation-summary.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { isIsolatedEnvKey } from "./seatd-environment.ts";
import { parseSpawnOptions } from "./spawn-options.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseLabelValue } from "./verbs-spawn-labels.ts";

const MAX_ARG = 32_768;
const MAX_ARGS = 256;
const MAX_TOTAL = 262_144;
const EPISODE = /^seat_[0-9]+$/u;
const SURROGATE = /\p{Cs}/u;
const PROFILE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u;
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
/** A seat's name as a caller may choose it: a `seat_<n>` id is the daemon's to give. */
function validSeat(name: JsonValue | undefined): name is string {
  return seatReference(name) && !EPISODE.test(name);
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
    if (typeof resourceId === "string" && ISOLATION_RESOURCE_ID.test(resourceId)) {
      return ok({ resourceId });
    }
  }
  return malformed("expected seat or resourceId");
}

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly spawnIsolated: VerbShape<IsolatedLaunch, JsonObject>;
    readonly isolationStatus: VerbShape<IsolationQuery, JsonObject>;
    readonly isolationReconcile: VerbShape<IsolationQuery, JsonObject>;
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
  access: {
    callers: "hostOnly",
    attach: "never",
    web: "never",
    mode: "admin",
    targetRelations: ["host"],
  },
  waits: false,
  targetArgument: undefined,
  capability: ISOLATED_SEATS_CAPABILITY,
} as const;
const ISOLATED_SPAWN: VerbSpec<IsolatedLaunch, JsonObject> = {
  ...hostOnly,
  addedCapabilities: [{ capability: ISOLATED_SEATS_CAPABILITY, place: 47 }],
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

export {
  ISOLATED_SPAWN,
  ISOLATION_RECONCILE,
  ISOLATION_STATUS,
  parseIsolationQuery,
  parseReconcile,
  parseSpawnIsolated,
};
