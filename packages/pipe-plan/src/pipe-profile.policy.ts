import { switchTranslatorOf } from "./pipe-model-switch.policy.ts";
import type {
  PipeHarness,
  PipeHarnessMap,
  PipeHarnessTranslator,
  PipeModelSwitch,
} from "./pipe-plan.types.ts";
import {
  err,
  type Fields,
  isFields,
  ok,
  optional,
  type Result,
  readFields,
  readName,
  readNameList,
  readText,
  readTextList,
} from "./pipe-profile-fields.policy.ts";

const PIPE_MODEL_SWITCH_KEYS: readonly string[] = ["prefix", "translator", "translatorArgs", "standInFlag"];
const PIPE_HARNESS_MAP_KEYS: readonly string[] = [
  "file",
  "program",
  "families",
  "harnesses",
  "inactiveHarnesses",
];
/**
 * `check` is the harness's agent check (`seatd-pipe --check`, apps/pipe/src/check): `seatd-pipe` reads it from the
 * profiles file itself, so the daemon knows the key and takes nothing from it.
 */
const PIPE_HARNESS_KEYS: readonly string[] = [
  "prefixes",
  "translator",
  "translatorArgs",
  "standInFlag",
  "check",
  // Read directly by the native pipe alongside check data.
  "terminal",
];
/*
 * `pipeModelSwitch` (docs/architecture.md section 2.1): how a pipe seat's launcher swaps the program under the seat when
 * Claude Desktop switches to or from a model another program serves. It is profile data, so a new provider's models
 * need only a profile, never a seatd release: the prefix its model names share, the absolute or `~/` path of the
 * program that serves them, and the flag that program takes the program it stands in for by.
 */

/** A long flag with no value of its own: a dash, then a letter or digit and name characters. */
const FLAG_SHAPE = /^--[A-Za-z0-9][A-Za-z0-9-]*$/u;
const HOME_PREFIX = "~/";

/** An absolute path or a home-relative `~/` path with no parent-folder traversal; `at` names it in a refusal. */
function readHomePath(raw: unknown, at: string): Result<string, string> {
  const text = readText(raw, at);
  if (!text.ok) {
    return text;
  }
  if (text.value.startsWith(HOME_PREFIX)) {
    const rest = text.value.slice(HOME_PREFIX.length);
    if (rest.length === 0 || rest.split("/").includes("..")) {
      return err(`${at} must be an absolute or ~/ path with no '..' segment`);
    }
    return ok(text.value);
  }
  if (!text.value.startsWith("/")) {
    return err(`${at} must be an absolute or ~/ path`);
  }
  return text;
}

/** How a program that serves other models is started: everything of a model switch but its prefix. */
function readSwitchTranslator(fields: Fields, at: string): Result<PipeHarnessTranslator, string> {
  const translator = readHomePath(fields.translator, `${at}.translator`);
  if (!translator.ok) {
    return translator;
  }
  const translatorArgs = optional(fields.translatorArgs, (present) =>
    readTextList(present, `${at}.translatorArgs`),
  );
  if (!translatorArgs.ok) {
    return translatorArgs;
  }
  const standInFlag = readText(fields.standInFlag, `${at}.standInFlag`);
  if (!standInFlag.ok) {
    return standInFlag;
  }
  if (!FLAG_SHAPE.test(standInFlag.value)) {
    return err(`${at}.standInFlag must be a long flag, such as '--stands-in-for'`);
  }
  return ok(
    switchTranslatorOf({
      translator: translator.value,
      translatorArgs: translatorArgs.value,
      standInFlag: standInFlag.value,
    }),
  );
}

function readPipeModelSwitch(raw: unknown): Result<PipeModelSwitch, string> {
  const fields: Result<Fields, string> = readFields(raw, {
    at: "pipeModelSwitch",
    keys: PIPE_MODEL_SWITCH_KEYS,
  });
  if (!fields.ok) {
    return fields;
  }
  const prefix = readText(fields.value.prefix, "pipeModelSwitch.prefix");
  if (!prefix.ok) {
    return prefix;
  }
  const translator = readSwitchTranslator(fields.value, "pipeModelSwitch");
  if (!translator.ok) {
    return translator;
  }
  return ok({ prefix: prefix.value, ...translator.value });
}

function readPipeModelSwitches(raw: unknown): Result<readonly PipeModelSwitch[], string> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return err("pipeModelSwitches must be a non-empty list of model switches");
  }
  const switches: PipeModelSwitch[] = [];
  for (const entry of raw) {
    const parsed = readPipeModelSwitch(entry);
    if (!parsed.ok) {
      return parsed;
    }
    switches.push(parsed.value);
  }
  return ok(switches);
}

/*
 * A profile's `pipeHarnessMap` (docs/harness-profiles.md, "Desktop model switches from Splice's harness map"): the
 * path of Splice's map, the families seatd reads from it, and, by Splice's harness id, the prefixes each harness
 * serves and how it is started. `inactiveHarnesses` holds shipped defaults that stay off until an operator explicitly
 * adds or patches that harness id under `harnesses`; a `null` entry under `harnesses` removes a harness.
 */

function readHarness(raw: unknown, at: string): Result<PipeHarness, string> {
  const fields: Result<Fields, string> = readFields(raw, { at, keys: PIPE_HARNESS_KEYS });
  if (!fields.ok) {
    return fields;
  }
  const prefixes = readTextList(fields.value.prefixes, `${at}.prefixes`);
  if (!prefixes.ok) {
    return prefixes;
  }
  if (prefixes.value.length === 0) {
    return err(`${at}.prefixes must name at least one model-name prefix`);
  }
  const translator = readSwitchTranslator(fields.value, at);
  if (!translator.ok) {
    return translator;
  }
  return ok({ prefixes: prefixes.value, ...translator.value });
}

function readInactiveHarnesses(raw: unknown): Result<Readonly<Record<string, Fields>>, string> {
  if (!isFields(raw)) {
    return err("pipeHarnessMap.inactiveHarnesses must be an object of harnesses by their id");
  }
  const inactive: Record<string, Fields> = {};
  for (const [id, entry] of Object.entries(raw)) {
    const at = `pipeHarnessMap.inactiveHarnesses.${id}`;
    const name = readName(id, at);
    if (!name.ok) {
      return name;
    }
    if (entry !== null) {
      const validated = readHarness(entry, at);
      if (!validated.ok) {
        return validated;
      }
      if (isFields(entry)) {
        inactive[name.value] = entry;
      }
    }
  }
  return ok(inactive);
}

function readHarnesses(
  raw: unknown,
  inactive: Readonly<Record<string, Fields>>,
): Result<Readonly<Record<string, PipeHarness>>, string> {
  if (!isFields(raw)) {
    return err("pipeHarnessMap.harnesses must be an object of harnesses by their id");
  }
  const harnesses: Record<string, PipeHarness> = {};
  for (const [id, entry] of Object.entries(raw)) {
    const at = `pipeHarnessMap.harnesses.${id}`;
    const name = readName(id, at);
    if (!name.ok) {
      return name;
    }
    if (entry !== null) {
      let candidate: unknown = entry;
      if (isFields(entry) && Object.hasOwn(inactive, name.value)) {
        candidate = { ...inactive[name.value], ...entry };
      }
      const harness = readHarness(candidate, at);
      if (!harness.ok) {
        return harness;
      }
      harnesses[name.value] = harness.value;
    }
  }
  return ok(harnesses);
}

function readPipeHarnessMap(raw: unknown): Result<PipeHarnessMap, string> {
  const fields: Result<Fields, string> = readFields(raw, {
    at: "pipeHarnessMap",
    keys: PIPE_HARNESS_MAP_KEYS,
  });
  if (!fields.ok) {
    return fields;
  }
  const file = readHomePath(fields.value.file, "pipeHarnessMap.file");
  if (!file.ok) {
    return file;
  }
  const program = optional(fields.value.program, (present) => readName(present, "pipeHarnessMap.program"));
  if (!program.ok) {
    return program;
  }
  const families = optional(fields.value.families, (present) =>
    readNameList(present, "pipeHarnessMap.families"),
  );
  if (!families.ok) {
    return families;
  }
  const inactive = optional(fields.value.inactiveHarnesses, readInactiveHarnesses);
  if (!inactive.ok) {
    return inactive;
  }
  const inactiveMap = inactive.value ?? {};
  const harnesses = optional(fields.value.harnesses, (present) => readHarnesses(present, inactiveMap));
  if (!harnesses.ok) {
    return harnesses;
  }
  return ok({
    file: file.value,
    program: program.value,
    families: families.value ?? [],
    harnesses: harnesses.value ?? {},
  });
}

export {
  PIPE_HARNESS_KEYS,
  PIPE_HARNESS_MAP_KEYS,
  PIPE_MODEL_SWITCH_KEYS,
  readPipeHarnessMap,
  readPipeModelSwitch,
  readPipeModelSwitches,
};
