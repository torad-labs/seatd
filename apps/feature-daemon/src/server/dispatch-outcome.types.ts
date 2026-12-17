import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Principal } from "#kernel/principal.ts";
import type { HandedReply } from "#kernel/reply-handover.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * What `execute` answers. A `reply` is the verb's wire result, wrapped in `ok: true` by the
 * connection. A `refused` is answered `ok: false` with its code and reason. The two stream kinds
 * are descriptors: the connection subscribes through events, writes the ack, and only then
 * releases held replay and paints the viewport snapshot, so the ack precedes every stream frame. A
 * `handedReply` is a reply whose result carries a handover: the connection delivers it when the frame is written
 * whole and returns it when the frame never will be.
 */
export type DispatchOutcome =
  | VerbReply
  | HandedReply<JsonObject>
  | {
      readonly kind: "spawned";
      readonly result: JsonValue;
      readonly episode: EpisodeId | undefined;
    }
  | {
      readonly kind: "attachStream";
      readonly seat: SeatName;
      /** The name the stream's frames carry, the call's own for a renamed seat; absent, `seat`. */
      readonly label?: SeatName | undefined;
      readonly viewport: GridSize | undefined;
      readonly canonical: GridSize | undefined;
      readonly shouldRestoreInputModes: boolean;
      readonly shouldAnswerTerminalQueries?: boolean;
    }
  | {
      readonly kind: "subscribeStream";
      readonly seat: SeatName;
      readonly isExitDetailed: boolean;
      /** The name the stream's frames carry, the call's own for a renamed seat; absent, `seat`. */
      readonly label?: SeatName | undefined;
    }
  | { readonly kind: "viewportResize"; readonly seat: SeatName; readonly viewport: GridSize };

/** One verb call as the connection hands it over: who called, the verb as sent, and its raw arguments. */
export interface DispatchRequest {
  readonly principal: Principal;
  readonly verb: string;
  readonly args: JsonObject | undefined;
  /**
   * Aborts when the connection the call came on is released, which ends a waiting call, a core verb's or an
   * extension's (09-wire-protocol.md, Waiting verbs). Every call carries one: a call made off the wire, as a test
   * makes one, gives its own.
   */
  readonly connectionLost: AbortSignal;
}
