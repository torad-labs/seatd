import { type PipeModelSwitch, readWireModelSwitch } from "@seatd/pipe-plan/model-switch";
import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireString, requireStringArray, stringOrUndefined } from "./result-field-readers.ts";

/*
 * What `pipeSpawn` and `pipeReport` answer (docs/architecture.md), and how a caller reads it. `verb-pipe-seat.ts` holds
 * the verbs themselves.
 */

/**
 * The launch: the argv the caller runs, the containment's wrapper first where the host enters a containment through
 * one (`systemd-run --scope` on Linux) and the program itself first where it does not, and the variables it sets over
 * its own environment, the containment's among them.
 * The caller's environment never reaches the daemon, so what the program was given, a credential included, stays
 * with the caller.
 */
interface PipeSpawnResult {
  readonly pipeUsage?: "turn";
  readonly seat: string;
  readonly token: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** The containment the process runs in, which an adoption names again; absent for an uncapped seat. */
  readonly scope: string | undefined;
  /**
   * True when this launch matched a session's one-shot bypass (`bypassOnFirstLaunch`,
   * docs/architecture.md section 3): the caller appends `--permission-mode bypassPermissions` to the program's
   * argv, and the daemon never says it again. Absent from a daemon that lacks the fact and from a launch
   * that matched none, which an older launcher reads as no field at all.
   */
  readonly firstLaunchBypass?: true | undefined;
  /**
   * Optional argv words the launcher appends when `firstLaunchBypass` is true, from the program's profile
   * (`bypassArgs`); absent uses Desktop's default `--permission-mode bypassPermissions`.
   */
  readonly bypassArgs?: readonly string[] | undefined;
  /**
   * How the launcher swaps the program when Desktop switches to or from a model served by another program
   * (docs/architecture.md section 2.1), as the program's profile names it: absent, the launcher relays every line to the
   * program it started. A field a launcher built before it ignores.
   */
  readonly modelSwitch?: PipeModelSwitch | undefined;
  /**
   * Optional list of model switches when multiple translator providers share one plain program (such as Gemini
   * and Codex under Claude Desktop). Absent from older daemons, which send `modelSwitch` alone.
   */
  readonly modelSwitches?: readonly PipeModelSwitch[] | undefined;
}

type PipeReportResult = Readonly<Record<string, never>>;

function readEnv(value: JsonValue | undefined): ParseResult<Readonly<Record<string, string>>> {
  if (!isJsonObjectValue(value)) {
    return malformed("reply has no env object");
  }
  const env: Record<string, string> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      return malformed(`reply env ${name} is not a string`);
    }
    env[name] = entry;
  }
  return ok(Object.freeze(env));
}

function readModelSwitches(value: JsonValue | undefined): readonly PipeModelSwitch[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const switches: PipeModelSwitch[] = [];
  for (const entry of value) {
    const parsed = readWireModelSwitch(entry);
    if (parsed !== undefined) {
      switches.push(parsed);
    }
  }
  if (switches.length === 0) {
    return undefined;
  }
  return switches;
}

/** Returns all configured model switches on `plan`, falling back to the single `modelSwitch` when present. */
function modelSwitchesOf(
  plan: Pick<PipeSpawnResult, "modelSwitch" | "modelSwitches">,
): readonly PipeModelSwitch[] {
  if (plan.modelSwitches !== undefined && plan.modelSwitches.length > 0) {
    return plan.modelSwitches;
  }
  if (plan.modelSwitch !== undefined) {
    return [plan.modelSwitch];
  }
  return [];
}

function readBypassArgs(value: JsonValue | undefined): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    return undefined;
  }
  const args: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      return undefined;
    }
    args.push(entry);
  }
  return args;
}

function readPipeSpawnResult(result: JsonValue): ParseResult<PipeSpawnResult> {
  const fields = objectOf(result);
  if (!fields.ok) {
    return fields;
  }
  const seat = requireString(fields.value, "seat");
  if (!seat.ok) {
    return seat;
  }
  const token = requireString(fields.value, "token");
  if (!token.ok) {
    return token;
  }
  const argv = requireStringArray(fields.value, "argv");
  if (!argv.ok) {
    return argv;
  }
  const env = readEnv(fields.value.env);
  if (!env.ok) {
    return env;
  }
  const modelSwitch = readWireModelSwitch(fields.value.modelSwitch);
  const modelSwitches = readModelSwitches(fields.value.modelSwitches);
  const plan: PipeSpawnResult = {
    seat: seat.value,
    token: token.value,
    argv: argv.value,
    env: env.value,
    scope: stringOrUndefined(fields.value, "scope"),
    ...(fields.value.pipeUsage === "turn" && { pipeUsage: "turn" }),
    ...(modelSwitch !== undefined && { modelSwitch }),
    ...(modelSwitches !== undefined && { modelSwitches }),
  };
  // Last, and only when the daemon said it: a launcher built before it reads the rest as it did, and ignores it.
  if (fields.value.firstLaunchBypass === true) {
    const bypassArgs = readBypassArgs(fields.value.bypassArgs);
    return ok({
      ...plan,
      firstLaunchBypass: true,
      ...(bypassArgs !== undefined && { bypassArgs }),
    });
  }
  return ok(plan);
}

function readPipeReportResult(result: JsonValue): ParseResult<PipeReportResult> {
  const fields = objectOf(result);
  if (!fields.ok) {
    return fields;
  }
  return ok({});
}

export type { PipeModelSwitch } from "@seatd/pipe-plan/model-switch";
export type { PipeReportResult, PipeSpawnResult };
export { modelSwitchesOf, readModelSwitches, readPipeReportResult, readPipeSpawnResult };
