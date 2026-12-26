import type { JsonRecord } from "./acp.types.ts";

/*
 * What an `apply_flag_settings` write asks of `agy` besides permissions. Desktop pushes an effort as
 * `{effortLevel, ultracode}` whenever the session has an Ultracode setting, `false` included, and turns Ultracode off on
 * its own with `{ultracode: false}`. `agy` has no Ultracode: the session takes the key as Claude Code takes it for a
 * model that cannot run it, as asked and not in effect, and `get_settings` says so (`ultracode: false`,
 * `ultracodeAvailable: false`), which is what Desktop reads to stop offering it. So an effort is never lost because
 * something rode along, and no reply claims `agy` runs Ultracode. Every other key is left out and named in the reply.
 */

const PERMISSIONS_KEY = "permissions";
const EFFORT_KEY = "effortLevel";
const ULTRACODE_KEY = "ultracode";

interface FlagWrite {
  /** The effort to ask `agy` for; none when the write names none it could take. */
  readonly effort: string | undefined;
  /** Whether the session takes anything of it. */
  readonly isTaken: boolean;
  /** The keys it does not take, `permissions` not among them (`acp-permission-scope.policy.ts`). */
  readonly notTaken: readonly string[];
}

function isTakenAs(key: string, value: unknown): boolean {
  if (key === ULTRACODE_KEY) {
    return typeof value === "boolean";
  }
  return key === EFFORT_KEY && typeof value === "string" && value.trim().length > 0;
}

function flagWriteOf(settings: JsonRecord | undefined): FlagWrite {
  const entries = Object.entries(settings ?? {}).filter(([key]) => key !== PERMISSIONS_KEY);
  const taken = new Map(entries.filter(([key, value]) => isTakenAs(key, value)));
  let effort: string | undefined;
  const asked = taken.get(EFFORT_KEY);
  if (typeof asked === "string") {
    effort = asked;
  }
  return {
    effort,
    isTaken: taken.size > 0,
    notTaken: entries.map(([key]) => key).filter((key) => !taken.has(key)),
  };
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
