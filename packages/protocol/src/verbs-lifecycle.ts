import {
  argumentsOf,
  requireStringField,
  strictOptionalBooleanField,
  strictOptionalStringArrayField,
  strictOptionalStringField,
  stringRecordField,
} from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseGroupField } from "./seat-placement.ts";
import { launchArguments } from "./verbs-spawn-labels.ts";
import { parseWorkLabelFields, type WorkLabelFields } from "./work-label.ts";

/** The last C0 control character's code, U+001F. */
const LAST_C0_CONTROL_CODE = 0x1f;
/** DEL's code, U+007F. */
const DELETE_CODE = 0x7f;

/** A session id is rejected on a C0 control character or DEL, whatever it would resume. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= LAST_C0_CONTROL_CODE || code === DELETE_CODE) {
      return true;
    }
  }
  return false;
}

/** A session id that is not a string is refused before its characters are looked at. */
function optionalSessionIdField(args: JsonObject, key: string): ParseResult<string | undefined> {
  const sessionId = strictOptionalStringField(args, key);
  if (!sessionId.ok) {
    return sessionId;
  }
  if (sessionId.value !== undefined && hasControlCharacter(sessionId.value)) {
    return malformed("session id contains control characters");
  }
  return sessionId;
}

interface DeclareEnvironment {
  readonly env?: Readonly<Record<string, string>>;
}

function declareEnvironment(args: JsonObject): ParseResult<DeclareEnvironment> {
  const env = stringRecordField(args, "env");
  if (!env.ok) {
    return env;
  }
  if (args.env === undefined || args.env === null) {
    return ok({});
  }
  return ok({ env: env.value });
}

/** The group and the work label a declare or a start stores beside the seat's program. */
function placementFieldsOf(
  present: JsonObject,
): ParseResult<{ readonly group: string | undefined } & WorkLabelFields> {
  const group = parseGroupField(present);
  if (!group.ok) {
    return group;
  }
  const work = parseWorkLabelFields(present);
  if (!work.ok) {
    return work;
  }
  return ok({ group: group.value, ...work.value });
}

/** An opt-in declaration guard; daemons that do not advertise it cannot receive `ifAbsent`. */
export const DECLARE_IF_ABSENT_CAPABILITY = "declare-if-absent";

/**
 * The fleet lifecycle verbs (docs/agent-integration.md). Where a field is optional,
 * absent and empty are different answers, and the parsers keep them apart: absent means "keep
 * what is stored", and the daemon decides what a stored default is. Behind `work-label`, `declare`
 * and `start` carry the seat's work label as `work`, which the daemon judges, or `clearWork: true`,
 * which takes the stored one off; sending neither keeps the stored label.
 */
export interface DeclareArguments extends WorkLabelFields {
  readonly env?: Readonly<Record<string, string>>;
  readonly seat: string;
  readonly provider: string;
  /** Required here; whether it is an absolute path is the daemon's to judge. */
  readonly workDir: string;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  /** Absent keeps the stored arguments. An array, even an empty one, replaces them. */
  readonly extraArgs: readonly string[] | undefined;
  /** True creates a declaration only when no durable row or live seat has this name. */
  readonly ifAbsent: boolean | undefined;
  /**
   * The harness conversation `resume` continues. Absent keeps the stored one. Free of control
   * characters when present. A fresh claude start pins its own and replaces it.
   */
  readonly harnessSessionId: string | undefined;
  /**
   * An optional model endpoint supported by the seat's profile. Absent keeps the stored one. Whether it is
   * loopback, and whether the provider may carry one at all, is the daemon's to judge.
   */
  readonly endpoint: string | undefined;
  /** Behind `seat-groups`: the group the seat runs in. Absent keeps the stored one. */
  readonly group: string | undefined;
}

export interface StartArguments extends WorkLabelFields {
  readonly env?: Readonly<Record<string, string>>;
  readonly seat: string;
  readonly provider: string | undefined;
  readonly workDir: string | undefined;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly extraArgs: readonly string[] | undefined;
  /** Free of control characters when present. */
  readonly resumeSessionId: string | undefined;
  /** Behind `seat-groups`: the group the seat runs in, stored as a declaration field. Absent keeps the stored one. */
  readonly group: string | undefined;
}

/** `resume` and `restart` take the same two arguments. */
export interface ResumeArguments {
  readonly seat: string;
  /** Free of control characters when present. */
  readonly sessionId: string | undefined;
}

/**
 * Every optional field of a fleet verb is read strictly: absent, or null, is not given, and a value
 * of the wrong type is MALFORMED. Reading it as absent would answer ok and keep what is stored, which is
 * not what the caller asked for. The legacy verbs keep their leniency byte for byte.
 */
export function parseDeclare(args: JsonObject | undefined): ParseResult<DeclareArguments> {
  const launch = launchArguments(argumentsOf(args));
  if (!launch.ok) {
    return launch;
  }
  const present = launch.value;
  const environment = declareEnvironment(present);
  if (!environment.ok) {
    return environment;
  }
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const provider = requireStringField(present, "provider");
  if (!provider.ok) {
    return provider;
  }
  const workDir = requireStringField(present, "workDir");
  if (!workDir.ok) {
    return workDir;
  }
  const model = strictOptionalStringField(present, "model");
  if (!model.ok) {
    return model;
  }
  const effort = strictOptionalStringField(present, "effort");
  if (!effort.ok) {
    return effort;
  }
  const extraArgs = strictOptionalStringArrayField(present, "extraArgs");
  if (!extraArgs.ok) {
    return extraArgs;
  }
  const ifAbsent = strictOptionalBooleanField(present, "ifAbsent");
  if (!ifAbsent.ok) {
    return ifAbsent;
  }
  const harnessSessionId = optionalSessionIdField(present, "harnessSessionId");
  if (!harnessSessionId.ok) {
    return harnessSessionId;
  }
  const endpoint = strictOptionalStringField(present, "endpoint");
  if (!endpoint.ok) {
    return endpoint;
  }
  const placement = placementFieldsOf(present);
  if (!placement.ok) {
    return placement;
  }
  return ok({
    ...environment.value,
    ...placement.value,
    seat: seat.value,
    provider: provider.value,
    workDir: workDir.value,
    model: model.value,
    effort: effort.value,
    extraArgs: extraArgs.value,
    ifAbsent: ifAbsent.value,
    harnessSessionId: harnessSessionId.value,
    endpoint: endpoint.value,
  });
}

export function parseStart(args: JsonObject | undefined): ParseResult<StartArguments> {
  const launch = launchArguments(argumentsOf(args));
  if (!launch.ok) {
    return launch;
  }
  const present = launch.value;
  const env = stringRecordField(present, "env");
  if (!env.ok) {
    return env;
  }
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const provider = strictOptionalStringField(present, "provider");
  if (!provider.ok) {
    return provider;
  }
  const workDir = strictOptionalStringField(present, "workDir");
  if (!workDir.ok) {
    return workDir;
  }
  const model = strictOptionalStringField(present, "model");
  if (!model.ok) {
    return model;
  }
  const effort = strictOptionalStringField(present, "effort");
  if (!effort.ok) {
    return effort;
  }
  const extraArgs = strictOptionalStringArrayField(present, "extraArgs");
  if (!extraArgs.ok) {
    return extraArgs;
  }
  const resumeSessionId = optionalSessionIdField(present, "resumeSessionId");
  if (!resumeSessionId.ok) {
    return resumeSessionId;
  }
  const placement = placementFieldsOf(present);
  if (!placement.ok) {
    return placement;
  }
  const environment: { env?: Readonly<Record<string, string>> } = {};
  if (present.env !== undefined && present.env !== null) {
    environment.env = env.value;
  }
  return ok({
    ...environment,
    ...placement.value,
    seat: seat.value,
    provider: provider.value,
    workDir: workDir.value,
    model: model.value,
    effort: effort.value,
    extraArgs: extraArgs.value,
    resumeSessionId: resumeSessionId.value,
  });
}

export function parseResume(args: JsonObject | undefined): ParseResult<ResumeArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const sessionId = optionalSessionIdField(present, "sessionId");
  if (!sessionId.ok) {
    return sessionId;
  }
  return ok({ seat: seat.value, sessionId: sessionId.value });
}
