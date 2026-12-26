import type { JsonObject } from "./json-value.types.ts";
import type { AttachAck } from "./messages.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import type { ResizeResult } from "./verb-results-seat-input.ts";
import { readResizeResult } from "./verb-results-seat-input.ts";
import { readAttachAck } from "./verb-results-streams.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseResize, type RawGridArguments } from "./verbs-seat-input.ts";
import { type AttachArguments, parseViewportStream } from "./verbs-streams.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly watch: VerbShape<AttachArguments, AttachAck>;
    readonly watchResize: VerbShape<WatchResizeArguments, ResizeResult>;
  }
}

const CAPABILITY_PLACE = 16;
const WATCH_CAPABILITY = "watch-viewport";

/** A watch resize always changes only the connection's viewport, regardless of any viewport flag. */
interface WatchResizeArguments {
  readonly seat: string;
  readonly grid: RawGridArguments;
}

function parseWatch(args: JsonObject | undefined): ParseResult<AttachArguments> {
  return parseViewportStream(args, "watch");
}

function parseWatchResize(args: JsonObject | undefined): ParseResult<WatchResizeArguments> {
  const resized = parseResize(args);
  if (!resized.ok) {
    return resized;
  }
  return ok({ seat: resized.value.seat, grid: resized.value.grid });
}

const WATCH_VERB: VerbSpec<AttachArguments, AttachAck> = {
  access: {
    callers: "everyone",
    attach: "ownSeat",
    web: "watch",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: WATCH_CAPABILITY,
  addedCapabilities: [{ capability: WATCH_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseWatch,
  readResult: readAttachAck,
};

const WATCH_RESIZE_VERB: VerbSpec<WatchResizeArguments, ResizeResult> = {
  access: {
    callers: "everyone",
    attach: "ownSeat",
    web: "watch",
    mode: "observe",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: WATCH_CAPABILITY,
  parseArguments: parseWatchResize,
  readResult: readResizeResult,
};

/** The two watch verbs, as the verb table holds them. */
const WATCH_VERBS: {
  readonly watch: VerbSpec<AttachArguments, AttachAck>;
  readonly watchResize: VerbSpec<WatchResizeArguments, ResizeResult>;
} = { watch: WATCH_VERB, watchResize: WATCH_RESIZE_VERB };

export type { WatchResizeArguments };
export { WATCH_CAPABILITY, WATCH_VERBS };
