import { isPlainRecord, stringProperty } from "./pipe-child-seats.policy.ts";

/*
 * The models and efforts a `ccd_session.start_session` call may name (32-pipe-seats.md section 2.1). Claude Desktop
 * ranks a requested model by the family word in its name (haiku, sonnet, opus, fable) and starts the session on the
 * caller's own model, saying nothing, whenever either name has none, as every gateway model's does. So the launcher
 * checks the model itself against the picker's own list, which Desktop hands every launch in `--managed-settings`,
 * and refuses a name the list does not hold with the list, as `set_session_model` does. It never rewrites a call:
 * what a session asked for is what Desktop reads, and the new session is launched on the listed id it names.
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

function undatedFormOf(model: string): string {
  return pickerFormOf(model).replace(DATE_TAG, "");
}

function normalFormOf(model: string): string {
  return undatedFormOf(model).toLowerCase();
}

/** Whether two names are one model to Desktop's picker, whatever their window tag, date or case. */
function isSameModel(one: string | undefined, other: string | undefined): boolean {
  return one !== undefined && other !== undefined && normalFormOf(one) === normalFormOf(other);
}

/** Whether two names are one model in the same letter case, ignoring date and window tag. */
function isExactModel(one: string | undefined, other: string | undefined): boolean {
  return one !== undefined && other !== undefined && undatedFormOf(one) === undatedFormOf(other);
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
 * The listed id `asked` names, by the two comparisons Claude Desktop itself makes when it places a session's model
 * (`childModel` and `set_session_model` in its bundle): the name is on the list exactly as written, or it is a
 * listed id with a date after it (`claude-opus-5-5-20261001`), which Desktop takes for that id. Nothing else is a
 * listed model to Desktop: a family word (`opus`), another case (`Claude-Opus-5-5`), a short name (`gem-4-neon`)
 * or a form it once registered each start the session on the caller's model, with nothing said. So those are the
 * names refused, and no name is guessed at, but for the caller's own model in another case (`ownModelNamedBy`). A context-window tag is not part of the name: the list holds none.
 * Nothing when the list does not hold the model; a launch that was given no list has nothing to check a name
 * against, so there every name is its own id, for Desktop to judge.
 */
function listedIdOf(asked: string, models: readonly string[]): string | undefined {
  const plain = pickerFormOf(asked);
  if (models.length === 0 || models.includes(plain)) {
    return plain;
  }
  const undated = plain.replace(DATE_TAG, "");
  return models.find((model) => model.replace(DATE_TAG, "") === undated);
}

/**
 * The caller's own model as its listed id, with the window tag `asked` carries (lower-cased), when `asked` names
 * that model in another letter case (with or without a date suffix) and the caller's own model is listed in `models`;
 * nothing for any other name or an unlisted own model. Desktop drops an unknown case to the caller's model on 3P
 * Desktop and passes it verbatim on 1P Desktop (where the child's launcher normalizes it). The window is no part of
 * the name: a caller that names none asked for none, and its child keeps the window Desktop gives it.
 */
function ownModelNamedBy(
  asked: string,
  own: string | undefined,
  models: readonly string[] = [],
): string | undefined {
  if (own === undefined || !isSameModel(asked, own)) {
    return undefined;
  }
  const listed = listedIdOf(own, models);
  if (listed === undefined) {
    return undefined;
  }
  return `${listed}${windowTagOf(asked).toLowerCase()}`;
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
  isExactModel,
  isSameModel,
  listedIdOf,
  ownModelNamedBy,
  parsedObject,
  permissionModeOfArgs,
  pickerFormOf,
  pickerModelsOf,
  recordIn,
  trimmed,
  unknownModelTextOf,
  windowTagOf,
  withEffort,
};
