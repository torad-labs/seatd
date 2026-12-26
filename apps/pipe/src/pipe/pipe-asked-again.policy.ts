import { replayedStateKeysOf } from "./pipe-control-replay.policy.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";

/*
 * Which of Desktop's requests may be asked of the next program when the one they went to stopped before it answered,
 * and which of them set the same thing, so that a later one takes the place of an earlier.
 */

/** The session's mode, which `pipe-mode-record.policy.ts` keeps rather than the replay. */
const PERMISSION_MODE = "set_permission_mode";
/** Requests that only read. */
const READ_SUBTYPES: ReadonlySet<string> = new Set([
  "get_context_usage",
  "get_settings",
  "get_usage",
  "mcp_status",
]);

function requestSubtypeOf(line: string): string | undefined {
  const read = seatLineOf(line);
  if (read.kind === "request") {
    return read.subtype;
  }
  return undefined;
}

/** What Desktop's request `line` sets to a value, none for one that sets nothing: a later one takes its place. */
function settingKeysOf(line: string): readonly string[] {
  if (requestSubtypeOf(line) === PERMISSION_MODE) {
    return [PERMISSION_MODE];
  }
  return replayedStateKeysOf(line);
}

/**
 * Whether Desktop's request `line` may be asked of the next program when the one it went to stopped before it answered:
 * it only reads, or sets something to a value, so asking twice does what asking once does, and the next program gives
 * its own yes or no. A model change is not one: a switch already under way decides the model.
 */
function isAskedAgain(line: string): boolean {
  return settingKeysOf(line).length > 0 || READ_SUBTYPES.has(requestSubtypeOf(line) ?? "");
}

export { isAskedAgain, settingKeysOf };
