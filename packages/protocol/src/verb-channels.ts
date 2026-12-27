import { argumentsOf, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireBoolean, requireNumber, requireString } from "./result-field-readers.ts";
import type { VerbShape as ChannelVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseWaitTimeout } from "./waits.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly waitFor: ChannelVerbShape<WaitForArguments, WaitForResult, true>;
    readonly signalChannel: ChannelVerbShape<ChannelArguments, SignalChannelResult>;
  }
}

const CAPABILITY_PLACE = 22;

/** A channel name: a letter or digit, then letters, digits and `._:-`, 128 at most. */
const CHANNEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

function parseChannel(args: JsonObject | undefined): ParseResult<ChannelArguments> {
  const channel = requireStringField(argumentsOf(args), "channel");
  if (!channel.ok) {
    return channel;
  }
  if (!CHANNEL_NAME.test(channel.value)) {
    return malformed("channel is a letter or digit, then letters, digits and ._:-, 128 at most");
  }
  return ok({ channel: channel.value });
}

/**
 * Offered when the daemon serves `waitFor` and `signalChannel`, as `tmux wait-for` and `tmux wait-for -S` work:
 * a caller waits on a named channel until another signals it. A signal no one waits for is kept, and the next
 * wait on that channel returns at once.
 */
export const WAIT_FOR_CAPABILITY = "wait-for";

export interface ChannelArguments {
  readonly channel: string;
}

/**
 * A wait's deadline is a waiting verb's (docs/agent-integration.md, Waiting verbs): 0 to `MAX_WAIT_MS`, the idle
 * lease, and that when absent. A caller that must wait longer, as `seatd wait-for` does, asks again.
 */
export interface WaitForArguments extends ChannelArguments {
  readonly timeoutMs: number;
}

export interface WaitForResult {
  readonly channel: string;
  /** False when the wait's deadline passed first. */
  readonly isSignaled: boolean;
}

export interface SignalChannelResult {
  readonly channel: string;
  /** How many waits this signal ended. 0 means none waited, and the signal is kept for the next one. */
  readonly woken: number;
}

export function parseWaitFor(args: JsonObject | undefined): ParseResult<WaitForArguments> {
  const named = parseChannel(args);
  if (!named.ok) {
    return named;
  }
  const timeoutMs = parseWaitTimeout(args);
  if (!timeoutMs.ok) {
    return timeoutMs;
  }
  return ok({ ...named.value, timeoutMs: timeoutMs.value });
}

export function parseSignalChannel(args: JsonObject | undefined): ParseResult<ChannelArguments> {
  return parseChannel(args);
}

export function readWaitForResult(result: JsonValue): ParseResult<WaitForResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const channel = requireString(shape.value, "channel");
  if (!channel.ok) {
    return channel;
  }
  const isSignaled = requireBoolean(shape.value, "signaled");
  if (!isSignaled.ok) {
    return isSignaled;
  }
  return ok({ channel: channel.value, isSignaled: isSignaled.value });
}

export function readSignalChannelResult(result: JsonValue): ParseResult<SignalChannelResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const channel = requireString(shape.value, "channel");
  if (!channel.ok) {
    return channel;
  }
  const woken = requireNumber(shape.value, "woken");
  if (!woken.ok) {
    return woken;
  }
  return ok({ channel: channel.value, woken: woken.value });
}

/**
 * Any principal but an attach grant may wait or signal, and neither names a seat: a seat's own launch command
 * waits for the host to signal it, as `tmux wait-for <channel> && exec ...` does in a pane.
 */
export const WAIT_FOR_VERB: VerbSpec<WaitForArguments, WaitForResult, true> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: true,
  targetArgument: undefined,
  capability: WAIT_FOR_CAPABILITY,
  addedCapabilities: [{ capability: WAIT_FOR_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseWaitFor,
  readResult: readWaitForResult,
};

export const SIGNAL_CHANNEL_VERB: VerbSpec<ChannelArguments, SignalChannelResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "shared-service",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: undefined,
  capability: WAIT_FOR_CAPABILITY,
  parseArguments: parseSignalChannel,
  readResult: readSignalChannelResult,
};
