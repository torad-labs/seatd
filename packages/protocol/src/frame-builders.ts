import { buildHelloResult, type HelloResult } from "./capabilities.ts";
import {
  EVENT_FRAME_TYPE,
  type ScopedAssessedActivity,
  type ScopedEventActivity,
  type ScopedEventIo,
  type ScopedEventKind,
  type SeatEventKind,
} from "./event-kinds.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { MAX_FRAME_BYTES } from "./limits.ts";
import type { WireFailure } from "./protocol-result.ts";
import { seatEndFields } from "./seat-end.ts";
import type { ViewportInput, ViewportPaintPhase } from "./viewport-input.ts";

const frameText = new TextEncoder();

function bodyBytesOf(payload: JsonValue): number {
  return frameText.encode(JSON.stringify(payload)).byteLength;
}

function detailedExitOf(
  exit: DetailedExitFrameInput,
  labels: readonly (readonly [string, string])[],
  omitted: readonly string[],
): JsonObject {
  const frame: JsonObject = {
    type: EVENT_FRAME_TYPE,
    event: "exit",
    seat: exit.seat,
    end: exit.end,
    pid: exit.pid,
    // Built from entries, so a label named `__proto__` stays a key.
    labels: Object.fromEntries(labels),
  };
  if (omitted.length === 0) {
    return frame;
  }
  return { ...frame, omittedLabels: omitted };
}

/**
 * Every frame the daemon or a client writes. Key order matters: `JSON.stringify` keeps insertion
 * order, and protocol 1 is copied byte for byte, so each literal below lists its keys in the same
 * order the legacy's `jsObj` does.
 */

/** The first frame on a connection (`server/SocketServer.kt:1518`). */
export function buildTokenFrame(token: string): JsonObject {
  return { token };
}

/**
 * A request, for a core verb or one an extension registers. `args` is omitted when there is none, as
 * a verb with no arguments sends none.
 */
export function buildVerbFrame(verb: string, args?: JsonObject): JsonObject {
  if (args === undefined) {
    return { verb };
  }
  return { verb, args };
}

/** A success (`server/Dispatch.kt:1688`). */
export function buildOkFrame(result: JsonValue): JsonObject {
  return { ok: true, result };
}

/** A refusal (`server/SocketServer.kt:445-448`). */
export function buildErrorFrame(failure: WireFailure): JsonObject {
  return {
    ok: false,
    error: failure.code,
    reason: failure.reason,
    ...seatEndFields(failure.ended),
    ...(failure.realmRefusal !== undefined && { realmRefusal: { ...failure.realmRefusal } }),
  };
}

/** The reply to the token frame (`server/SocketServer.kt:460-470`). */
export function buildHelloFrame(capabilities?: readonly string[], launcherChallenge?: string): JsonObject {
  const hello: HelloResult = buildHelloResult(capabilities);
  return {
    ok: true,
    result: {
      ...(launcherChallenge !== undefined && { launcherChallenge }),
      authenticated: hello.authenticated,
      protocolVersion: hello.protocolVersion,
      capabilities: hello.capabilities,
      writeEnc: hello.writeEnc,
    },
  };
}

/**
 * A subscriber's notification: the kind and the seat, never a payload, whatever the kind
 * (`server/SocketServer.kt:472-475`).
 */
export function buildEventFrame(kind: SeatEventKind, seat: string): JsonObject {
  return { type: EVENT_FRAME_TYPE, event: kind, seat };
}

export interface DetailedExitFrameInput {
  readonly seat: string;
  /** The episode's end in the `end_reason` spelling, or null for a generation with no episode. */
  readonly end: string | null;
  /** The generation's pid, or null for one that never had a process. */
  readonly pid: number | null;
  readonly labels: Readonly<Record<string, string>>;
}

/**
 * A detailed subscriber's exit, behind `exit-detail`: the plain exit's three keys, then how the
 * episode ended, the pid and the labels, in that order (17-evaluation-layer.md section 4).
 *
 * It fits one frame whenever the seat's plain exit does. Protocol 1's `episodeLabel` and
 * `policyLineage` values have no length bound, and neither has the seat's name, so a spawn that fit
 * can stamp labels whose exit would not. Then the longest label values are left out, longest first,
 * until the exit fits, and `omittedLabels` names the keys left out, in the map's order. When even an
 * exit with no labels is too large, which only a seat name near the frame limit can make it, the
 * plain exit is answered instead.
 */
export function buildDetailedExitFrame(exit: DetailedExitFrameInput): JsonObject {
  const entries = Object.entries(exit.labels);
  const whole = detailedExitOf(exit, entries, []);
  if (bodyBytesOf(whole) <= MAX_FRAME_BYTES) {
    return whole;
  }
  const sizes = new Map(entries.map(([key, value]) => [key, bodyBytesOf(value)]));
  const longestFirst = [...entries].sort(([a], [b]) => (sizes.get(b) ?? 0) - (sizes.get(a) ?? 0));
  const leftOut = new Set<string>();
  for (const [key] of longestFirst) {
    leftOut.add(key);
    const shaped = detailedExitOf(
      exit,
      entries.filter(([label]) => !leftOut.has(label)),
      entries.filter(([label]) => leftOut.has(label)).map(([label]) => label),
    );
    if (bodyBytesOf(shaped) <= MAX_FRAME_BYTES) {
      return shaped;
    }
  }
  return buildEventFrame("exit", exit.seat);
}

/** An attach observer's output, which does carry the bytes (`server/SocketServer.kt:480-497`). */
export function buildAttachOutputFrame(
  seat: string,
  chunk: string,
  options?: {
    readonly viewportInput: ViewportInput | undefined;
    readonly viewportPaint?: ViewportPaintPhase;
  },
): JsonObject {
  const viewportInput = options?.viewportInput;
  const frame = { type: EVENT_FRAME_TYPE, event: "output", seat, data: chunk };
  if (options?.viewportPaint !== undefined) {
    if (viewportInput !== undefined) {
      return { ...frame, viewportPaint: options.viewportPaint, viewportInput: { ...viewportInput } };
    }
    return { ...frame, viewportPaint: options.viewportPaint };
  }
  if (viewportInput !== undefined) {
    return {
      ...frame,
      viewportInput: { ...viewportInput },
    };
  }
  return frame;
}

export interface AttachExitFrameInput {
  readonly seat: string;
  readonly exitCode: number;
  readonly signal: number;
}

/** The exit reported to an attach observer, without inferring a code from a signal. */
export function buildAttachExitFrame(exit: AttachExitFrameInput): JsonObject {
  return {
    type: EVENT_FRAME_TYPE,
    event: "exit",
    seat: exit.seat,
    exitCode: exit.exitCode,
    signal: exit.signal,
  };
}

/**
 * Told to an attach observer whose queue filled: the stream skipped ahead, so repaint rather than
 * trust what arrives next (`server/SocketServer.kt:523`).
 */
export function buildDivergedFrame(seat: string): JsonObject {
  return { type: EVENT_FRAME_TYPE, event: "diverged", seat };
}

export interface ScopedEventFrameInput {
  readonly kind: ScopedEventKind;
  readonly seat: string;
  readonly group: string | null;
  readonly pid: number | null;
  readonly io: ScopedEventIo;
  readonly activity: ScopedEventActivity;
  readonly exitCode?: number | null;
  readonly signal?: number | null;
  readonly seq?: number;
  /** What the daemon assessed, for a subscriber that asked for it; appended after every field above. */
  readonly assessedActivity?: ScopedAssessedActivity;
}

/**
 * A group-scoped or daemon-wide push event (`subscribe-events`): starts with the protocol-1 event
 * header (`type`, `event`, `seat`) and appends scoped metadata at the end.
 */
export function buildScopedEventFrame(input: ScopedEventFrameInput): JsonObject {
  const frame: Record<string, JsonValue> = {
    type: EVENT_FRAME_TYPE,
    event: input.kind,
    seat: input.seat,
    group: input.group,
    pid: input.pid,
    io: input.io,
    activity: input.activity,
  };
  if (input.kind === "exit") {
    frame.exitCode = input.exitCode ?? null;
    frame.signal = input.signal ?? null;
  }
  if (input.seq !== undefined) {
    frame.seq = input.seq;
  }
  if (input.assessedActivity !== undefined) {
    frame.assessedActivity = input.assessedActivity;
  }
  return frame;
}
