import { recordOf } from "../pipe/pipe-open-turn.policy.ts";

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
  readonly tokens: number | undefined;
  /** Whether a bridge measured the tokens of the prompt itself, and the program's own counters were not read. */
  readonly isPrompt: boolean;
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

/**
 * What an identified result says of its turn's spend. Whether the result ended a turn, and whether it was seen
 * before, is `pipe-result.policy.ts`'s to say; nothing here decides it.
 */
function turnReadingOf(frame: Readonly<Record<string, unknown>>): TurnReading {
  const hasBridgeReading =
    frame.seatd_usage_source !== undefined ||
    frame.seatd_usage_tokens !== undefined ||
    frame.seatd_context_tokens !== undefined;
  if (!hasBridgeReading) {
    return {
      tokens: tokensOf(frame),
      isPrompt: false,
      current: readingOf(frame),
      contextTokens: undefined,
    };
  }
  return {
    tokens: promptTokensOf(frame),
    isPrompt: true,
    current: undefined,
    contextTokens: positiveCount(frame.seatd_context_tokens),
  };
}

/** A matched get_context_usage response measures the window, not its capacity or a turn's spend. */
function contextOf(reply: Readonly<Record<string, unknown>>): number | undefined {
  if (reply.subtype !== "success") {
    return undefined;
  }
  return positiveCount(recordOf(reply, "response")?.totalTokens);
}

export type { Reading };
export { contextOf, turnReadingOf };
