import { isPlainRecord, stringProperty } from "./pipe-child-seats.policy.ts";

/*
 * The models and efforts a `ccd_session.start_session` call may name (32-pipe-seats.md section 2.1). Claude Desktop
 * ranks a requested model by the family word in its name (haiku, sonnet, opus, fable) and starts the session on the
 * caller's own model, saying nothing, whenever either name has none, as every gateway model's does. So the launcher
 * resolves the model itself against the picker's own list, which Desktop hands every launch in `--managed-settings`,
 * and refuses a name the list does not hold with the list, as `set_session_model` does.
 */

/** The mode in which Desktop changes a session's model at another session's word without asking the user. */
const BYPASS_MODE = "bypassPermissions";
/** A context-window tag such as `[1m]`, which Desktop puts on a launch's `--model` and its picker does not list. */
const WINDOW_TAG = /\[\d+[km]\]$/iu;
/** A model's dated form, which Desktop's picker matches to its undated id. */
const DATE_TAG = /-20\d{6}$/u;
const MANAGED_SETTINGS_FLAG = "--managed-settings";
const SETTINGS_FLAG = "--settings";
const EFFORT_FLAG = "--effort";
const PERMISSION_MODE_FLAG = "--permission-mode";
/** Desktop's effort levels, lowest first. */
const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

type JsonObject = Readonly<Record<string, unknown>>;

/** `record[key]` as text, trimmed, when it holds any. */
function trimmed(record: JsonObject | undefined, key: string): string | undefined {
  if (record === undefined) {
    return undefined;
  }
  const value = stringProperty({ ...record }, key)?.trim();
  if (value === undefined || value.length === 0) {
    return undefined;
  }
  return value;
}

function recordIn(record: JsonObject | undefined, key: string): JsonObject | undefined {
  const value = record?.[key];
  if (isPlainRecord(value)) {
    return value;
  }
  return undefined;
}

/** The JSON object `text` holds; nothing for any other text. */
function parsedObject(text: string): JsonObject | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainRecord(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}

/** A model's name as Desktop's picker lists it: without a context-window tag. */
function pickerFormOf(model: string): string {
  return model.trim().replace(WINDOW_TAG, "");
}

function normalFormOf(model: string): string {
  return pickerFormOf(model).replace(DATE_TAG, "").toLowerCase();
}

/** Whether two names are one model to Desktop's picker, whatever their window tag, date or case. */
function isSameModel(one: string | undefined, other: string | undefined): boolean {
  return one !== undefined && other !== undefined && normalFormOf(one) === normalFormOf(other);
}

/** What follows `flag` on a launch, in either spelling. */
function flagValueOf(args: readonly string[], flag: string): string | undefined {
  for (const [index, arg] of args.entries()) {
    if (arg === flag) {
      return args[index + 1];
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

/** `args` with `flag` given `value`, in the spelling it already has, or appended when the launch named none. */
function withFlagValue(args: readonly string[], flag: string, value: string): string[] {
  const replaced = [...args];
  for (const [index, arg] of replaced.entries()) {
    if (arg === flag && index + 1 < replaced.length) {
      replaced[index + 1] = value;
      return replaced;
    }
    if (arg.startsWith(`${flag}=`)) {
      replaced[index] = `${flag}=${value}`;
      return replaced;
    }
  }
  return [...replaced, `${flag}=${value}`];
}

/** The ids Desktop's model picker offers, as Desktop gave them to this launch; none when it gave no list. */
function pickerModelsOf(args: readonly string[]): readonly string[] {
  const listed = parsedObject(flagValueOf(args, MANAGED_SETTINGS_FLAG) ?? "")?.availableModels;
  if (!Array.isArray(listed)) {
    return [];
  }
  return listed.filter((model): model is string => typeof model === "string" && model.length > 0);
}

/**
 * The picker's id for `asked`: itself without a window tag when listed, else the listed id of the same name in
 * another case or without its date, else the one listed id that holds `asked` as whole words of its name (`opus`
 * for `claude-opus-5-5`, `gem-4-neon` for `claude-antigravity--gem-4-neon`). Nothing when the list holds no such
 * model, or more than one. A launch that was given no list resolves every name to its picker form, for Desktop to
 * judge.
 */
function resolveModel(asked: string, models: readonly string[]): string | undefined {
  const plain = pickerFormOf(asked);
  if (models.length === 0 || models.includes(plain)) {
    return plain;
  }
  const same = models.find((model) => isSameModel(model, asked));
  if (same !== undefined || plain.length === 0) {
    return same;
  }
  const words = `-${plain.toLowerCase()}-`;
  const holding = models.filter((model) => `-${model.toLowerCase()}-`.includes(words));
  if (holding.length === 1) {
    return holding[0];
  }
  return undefined;
}

/** The context-window tag a model's name ends with, such as `[1m]`; empty when it has none. */
function windowTagOf(model: string): string {
  return WINDOW_TAG.exec(model.trim())?.[0] ?? "";
}

/** What `set_session_model` answers for a name the picker does not list, word for word. */
function unknownModelTextOf(asked: string, models: readonly string[]): string {
  return `Unknown model "${asked}". Available: ${models.map((model) => `"${model}"`).join(", ")}.`;
}

/** `effort`, lowered to the highest level Desktop's settings on this launch allow `model`, when they cap it. */
function effortFor(args: readonly string[], model: string, effort: string): string {
  const caps = recordIn(parsedObject(flagValueOf(args, SETTINGS_FLAG) ?? ""), "modelSettings");
  const cap = trimmed(recordIn(caps, pickerFormOf(model)), "maxEffortLevel");
  if (cap === undefined) {
    return effort;
  }
  const level = EFFORTS.indexOf(effort);
  const limit = EFFORTS.indexOf(cap);
  if (level < 0 || limit < 0 || level <= limit) {
    return effort;
  }
  return cap;
}

/** Whether `effort` is one of Desktop's levels: no other word is put on a launch. */
function isEffort(effort: string | undefined): effort is string {
  return effort !== undefined && EFFORTS.includes(effort);
}

/** The effort a launch names. */
function effortOfArgs(args: readonly string[]): string | undefined {
  return flagValueOf(args, EFFORT_FLAG);
}

/** `args` with the launch's effort set to `effort`. */
function withEffort(args: readonly string[], effort: string): string[] {
  return withFlagValue(args, EFFORT_FLAG, effort);
}

/** The permission mode Desktop started a launch in. */
function permissionModeOfArgs(args: readonly string[]): string | undefined {
  return flagValueOf(args, PERMISSION_MODE_FLAG);
}

export type { JsonObject };
export {
  BYPASS_MODE,
  effortFor,
  effortOfArgs,
  isEffort,
  isSameModel,
  parsedObject,
  permissionModeOfArgs,
  pickerFormOf,
  pickerModelsOf,
  recordIn,
  resolveModel,
  trimmed,
  unknownModelTextOf,
  windowTagOf,
  withEffort,
};
