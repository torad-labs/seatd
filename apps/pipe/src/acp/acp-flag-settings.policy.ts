import type { JsonRecord } from "./acp.types.ts";

/*
 * Which `apply_flag_settings` writes, other than permissions, `agy` takes. Desktop pushes an effort as
 * `{effortLevel, ultracode}` whenever the session has an Ultracode setting, `false` included, and turns Ultracode off on
 * its own with `{ultracode: false}`. `agy` has no Ultracode: the session takes the key as Claude Code takes it for a
 * model that cannot run it, as asked and not in effect, and `get_settings` says so (`ultracode: false`,
 * `ultracodeAvailable: false`), which is what Desktop reads to stop offering it. So an effort is never lost because
 * Ultracode rode along, and no reply claims `agy` runs Ultracode. Every other key is still refused with the whole write:
 * the session cannot say of it what `agy` holds.
 */

const EFFORT_KEY = "effortLevel";
const ULTRACODE_KEY = "ultracode";
const TAKEN_KEYS: ReadonlySet<string> = new Set([EFFORT_KEY, ULTRACODE_KEY]);

/** A write the session takes: the effort to ask `agy` for, or none when the write carries only Ultracode. */
interface FlagWrite {
  readonly effort: string | undefined;
}

/** What a settings write asks of `agy`, or undefined when it carries anything the session does not take as asked. */
function flagWriteOf(settings: JsonRecord | undefined): FlagWrite | undefined {
  if (settings === undefined) {
    return undefined;
  }
  const keys = Object.keys(settings);
  if (keys.length === 0 || !keys.every((key) => TAKEN_KEYS.has(key))) {
    return undefined;
  }
  if (Object.hasOwn(settings, ULTRACODE_KEY) && typeof settings[ULTRACODE_KEY] !== "boolean") {
    return undefined;
  }
  if (!Object.hasOwn(settings, EFFORT_KEY)) {
    return { effort: undefined };
  }
  const effort = settings[EFFORT_KEY];
  if (typeof effort !== "string" || effort.trim().length === 0) {
    return undefined;
  }
  return { effort };
}

/** The answer to `get_settings` of a session on a program with no Ultracode: what is in effect, and that it cannot run. */
function settingsAnswerOf(held: {
  readonly model: string;
  readonly effort: string | undefined;
  readonly permissionMode: string;
}): JsonRecord {
  const { model, effort } = held;
  return {
    applied: { ...held, ultracode: false, ultracodeAvailable: false },
    effective: { model, effortLevel: effort },
    sources: [],
    errors: [],
  };
}

export type { FlagWrite };
export { flagWriteOf, settingsAnswerOf };
