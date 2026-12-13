import { parsedSeatLine, recordOf } from "./pipe-open-turn.policy.ts";

interface Reading {
  readonly session: string;
  readonly total: number;
}

const INPUT = "input_tokens";
const OUTPUT = "output_tokens";
const CACHE_READ = "cache_read_input_tokens";
const CACHE_CREATED = "cache_creation_input_tokens";
const SESSION = "session_id";
const COST = "total_cost_usd";
const RESULT_UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu;

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function positiveCount(value: unknown): number | undefined {
  if (isCount(value) && value > 0) {
    return value;
  }
  return undefined;
}

/** Only sum counters known to belong to one turn, never a transcript tail or Codex thread size. */
function tokensOf(frame: Readonly<Record<string, unknown>>): number | undefined {
  const usage = recordOf(frame, "usage");
  if (usage === undefined) {
    return undefined;
  }
  const input = usage[INPUT];
  const output = usage[OUTPUT];
  const { [CACHE_READ]: read = 0, [CACHE_CREATED]: written = 0 } = usage;
  if (!(isCount(input) && isCount(output) && isCount(read) && isCount(written))) {
    return undefined;
  }
  return positiveCount(input + output + read + written);
}

function readingOf(frame: Readonly<Record<string, unknown>>): Reading | undefined {
  const session = frame[SESSION];
  const total = frame[COST];
  if (typeof session !== "string" || session.trim().length === 0) {
    return undefined;
  }
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) {
    return undefined;
  }
  return { session, total };
}

interface TurnReading {
  readonly key: string | undefined;
  readonly tokens: number | undefined;
  readonly current: Reading | undefined;
  readonly contextTokens: number | undefined;
}

/** A tagged prompt may carry an authoritative total or, on earlier bridges, a complete usage split. */
function promptTokensOf(frame: Readonly<Record<string, unknown>>): number | undefined {
  if (frame.seatd_usage_source !== "acp-prompt") {
    return undefined;
  }
  if (frame.seatd_usage_tokens !== undefined) {
    return positiveCount(frame.seatd_usage_tokens);
  }
  return tokensOf(frame);
}

function turnReadingOf(
  line: string,
  source: { readonly isNative: boolean; readonly canMeterUsage: boolean },
): TurnReading | undefined {
  const frame = parsedSeatLine(line);
  const id = frame?.uuid;
  if (
    frame?.type !== "result" ||
    frame.isReplay === true ||
    (frame.parent_tool_use_id !== undefined && frame.parent_tool_use_id !== null)
  ) {
    return undefined;
  }
  // Legacy results still settle a turn. Without an identity there is no safe spend to accumulate.
  if (typeof id !== "string" || !RESULT_UUID.test(id)) {
    return { key: undefined, tokens: undefined, current: undefined, contextTokens: undefined };
  }
  const key = id.toLowerCase();
  // The UUID settles one turn even when this profile makes no usage promises.
  if (!source.canMeterUsage) {
    return { key, tokens: undefined, current: undefined, contextTokens: undefined };
  }
  // A profile may run a bridge directly rather than reach it through a model switch.
  const hasBridgeReading =
    frame.seatd_usage_source !== undefined ||
    frame.seatd_usage_tokens !== undefined ||
    frame.seatd_context_tokens !== undefined;
  if (source.isNative && !hasBridgeReading) {
    return { key, tokens: tokensOf(frame), current: readingOf(frame), contextTokens: undefined };
  }
  const tokens = promptTokensOf(frame);
  const contextTokens = positiveCount(frame.seatd_context_tokens);
  return { key, tokens, current: undefined, contextTokens };
}

/** A matched get_context_usage response measures the window, not its capacity or a turn's spend. */
function contextOf(line: string): number | undefined {
  const frame = parsedSeatLine(line);
  if (frame === undefined) {
    return undefined;
  }
  const reply = recordOf(frame, "response");
  if (reply?.subtype !== "success") {
    return undefined;
  }
  return positiveCount(recordOf(reply, "response")?.totalTokens);
}

export type { Reading };
export { contextOf, turnReadingOf };
