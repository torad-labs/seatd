import type { WriteEncoding } from "./capabilities.ts";
import type { ErrorCode } from "./error-codes.ts";
import type { ScopedAssessedActivity, ScopedEventActivity, ScopedEventIo } from "./event-kinds.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { ProtocolVersion } from "./protocol-version.ts";
import type { OrUnknown } from "./result-field-readers.ts";
import type { SeatEnd } from "./seat-end.ts";
import type { RealmRefusal } from "./verb-spec.ts";
import type { ViewportInput, ViewportPaintPhase } from "./viewport-input.ts";

/* ── what a client sends ─────────────────────────────────────────────────────────────────────── */

/** The first frame on every connection. There is no hello verb (`server/SocketServer.kt:1607`). */
export interface TokenFrame {
  readonly token: string;
}

/** Every later frame. Requests carry no id; replies come back in request order. */
export interface VerbFrame {
  readonly verb: string;
  readonly args?: JsonObject;
}

/* ── what the daemon sends back ──────────────────────────────────────────────────────────────── */

/** A success. `result` is the verb's own shape, or the hello's (`server/SocketServer.kt:460`). */
export interface OkResponseFrame {
  readonly ok: true;
  readonly result: JsonValue;
}

/**
 * A refusal. Both fields are always present (`server/SocketServer.kt:445-448`). A client reads a code it does
 * not know as `"unknown"`, with the reason untouched, so a newer daemon may add a code (docs/agent-integration.md section 3.3).
 * A refusal of a seat that has ended may carry, beside its reason, optional fields that say how (`SeatEnd`).
 */
export interface ErrorResponseFrame {
  readonly ok: false;
  readonly error: OrUnknown<ErrorCode>;
  readonly reason: string;
  /** How the seat the refusal names last ended, when the daemon sent it. Absent from a daemon that does not. */
  readonly ended?: SeatEnd;
  /** Structured K2 realm refusal detail when a scoped realm boundary rejected the request. */
  readonly realmRefusal?: RealmRefusal;
}

export type ResponseFrame = OkResponseFrame | ErrorResponseFrame;

/* ── events ──────────────────────────────────────────────────────────────────────────────────── */

/**
 * An event off the wire. The wire carries `{"type":"event","event":<kind>,"seat":<seat>}` plus, on
 * the attach lane only, a payload.
 *
 * The two lanes differ and the difference is the protocol:
 *   - **subscribe** sends notifications with no payload, whatever the kind
 *     (`server/SocketServer.kt:472-475`, called at `:1243`).
 *   - **attach** sends `output` and `exit` with payload, and forwards nothing else
 *     (`server/SocketServer.kt:480-497`), plus `diverged` when an observer's queue overflows. One
 *     exception: a viewport stream the daemon cannot paint ends with a payload-free `exit`, which
 *     says the stream ended while the seat runs on.
 *
 * `chunk` carries the wire key `data`. The kinds keep their wire spelling.
 */
/** Optional metadata carried on group-scoped and daemon-wide push events (`subscribe-events`). */
export interface ScopedEventFields {
  readonly group?: string | null;
  readonly pid?: number | null;
  readonly io?: ScopedEventIo;
  readonly activity?: ScopedEventActivity;
  readonly seq?: number;
  /**
   * What the daemon assessed, `unknown` included, on an `activity` event of a subscriber that asked for it
   * (`subscribe-events-assessed`); absent otherwise.
   */
  readonly assessedActivity?: ScopedAssessedActivity;
}

/**
 * A subscriber's silence watch (`silent-for`): `silent` once the seat printed nothing for the subscriber's
 * threshold, with what the daemon last sampled of its processes, and `resumed` when it prints again.
 */
export interface SeatSilenceMessage {
  readonly kind: "silent" | "resumed";
  readonly seat: string;
  readonly silentForMs: number;
  readonly lastOutputAt: number | null;
  readonly processCount?: number | null;
  readonly cpuDeltaTicks?: number | null;
}

export type SeatEventMessage =
  | ({
      readonly kind: "output";
      readonly seat: string;
      readonly chunk?: string;
      readonly viewportInput?: ViewportInput;
      readonly viewportPaint?: ViewportPaintPhase;
    } & ScopedEventFields)
  | ({
      readonly kind: "exit";
      readonly seat: string;
      readonly exitCode?: number;
      readonly signal?: number;
      /** A detailed subscriber's (`exit-detail`): the episode's end, null when it had none. */
      readonly end?: string | null;
      /** A detailed subscriber's or scoped subscriber's: the generation's pid, null when it had no process. */
      readonly pid?: number | null;
      /** A detailed subscriber's: the labels the spawn stamped, less any `omittedLabels` names. */
      readonly labels?: Readonly<Record<string, string>>;
      /**
       * A detailed subscriber's, present only when the exit left labels out to fit one frame: their
       * keys, in the map's order. Only protocol 1's unbounded fields can stamp a label that long.
       */
      readonly omittedLabels?: readonly string[];
    } & Omit<ScopedEventFields, "pid">)
  | { readonly kind: "screen-hash-change"; readonly seat: string }
  | ({ readonly kind: "diverged"; readonly seat: string } & ScopedEventFields)
  | ({ readonly kind: "spawned"; readonly seat: string } & ScopedEventFields)
  | ({ readonly kind: "activity"; readonly seat: string } & ScopedEventFields)
  | SeatSilenceMessage
  /** A kind this build does not know. A client ignores it rather than failing, so a daemon may
   *  add one without breaking an old peer. `unknown` is the legacy's own fallback for an event
   *  with no type (`server/SocketServer.kt:1230`). */
  | { readonly kind: "unrecognized"; readonly eventName: string; readonly seat: string };

/* ── a frame, before it is known to be one of the above ──────────────────────────────────────── */

/**
 * What a decoded frame turned out to be. A client reads responses and events off one stream, and
 * the `type` key is what tells them apart (`attach/SeatdSocketClient.kt`).
 */
export type InboundMessage =
  | { readonly kind: "response"; readonly response: ResponseFrame }
  | { readonly kind: "event"; readonly event: SeatEventMessage };

/* ── the hello, and the acknowledgements that open a stream ──────────────────────────────────── */

/**
 * The reply to the token frame, as a client reads it. `capabilities` is a list of plain strings,
 * not the closed union `HelloResult` advertises: a newer daemon may name one this build has never
 * heard of, and dropping it would hide from the caller what the daemon just offered.
 */
export interface HelloMessage {
  readonly launcherChallenge?: string;
  readonly isAuthenticated: true;
  readonly protocolVersion: ProtocolVersion;
  readonly capabilities: readonly string[];
  readonly writeEncodings: readonly WriteEncoding[];
}

/** `subscribe`'s acknowledgement, wire `{subscribed:true,seat}` (`server/Dispatch.kt:1422-1423`). */
export interface SubscribeAck {
  readonly isSubscribed: true;
  readonly seat: string;
}

/** The grid a viewport attach is looking through (`server/Dispatch.kt:1544-1549`). */
export interface ViewportAck {
  readonly cols: number;
  readonly rows: number;
  readonly canonicalCols: number;
  readonly canonicalRows: number;
}

/**
 * `attach`'s acknowledgement, wire `{attached:true,seat,writeEnc}`, and for a viewport attach the
 * additional `viewport` (`server/Dispatch.kt:1468-1473,1534-1550`).
 */
export interface AttachAck {
  readonly isAttached: true;
  readonly seat: string;
  readonly writeEncodings: readonly WriteEncoding[];
  readonly viewport?: ViewportAck;
}
