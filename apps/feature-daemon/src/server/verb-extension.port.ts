import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbClass } from "#features/access/authorization.types.ts";
import type { ScreenHash } from "#features/screen/screen.types.ts";
import type { SeatExit } from "#features/seats/seat.types.ts";
import type { Principal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * What the server needs from an extension that serves verbs (17-evaluation-layer.md section 6.3).
 * The core names no extension: the root hands the server the ones it runs, and a daemon with none
 * answers each of their verbs as an unknown one.
 */
export interface VerbExtension {
  /** Graceful admission close, before seats drain. Never called to reconstruct a crash. */
  shutdown?(): void;
  /** Capability strings it adds to the hello. */
  readonly capabilities: readonly string[];
  /** Its verbs by wire name. No core verb is among them, and the root refuses one that is. */
  readonly verbs: ReadonlyMap<string, ExtensionVerb>;
}

export interface ExtensionVerb {
  /** The class it carries, as a core verb does. No verdict depends on it: every principal but an attach one may call it. */
  readonly verbClass: VerbClass;
  /** Open to the local host alone: any other principal hears PRINCIPAL_DENIED before its arguments are parsed. */
  readonly isHostOnly?: boolean;
  /** Open to a running seat alone, the one that presents its own token: any other principal hears PRINCIPAL_DENIED before its arguments are parsed. */
  readonly isSeatOnly?: boolean;
  /** The seat the call addresses; undefined when it names none. */
  targetOf(caller: Principal, args: JsonObject | undefined): SeatName | undefined;
  /** Parses the arguments. The reason is answered MALFORMED. */
  parse(args: JsonObject | undefined): Result<ExtensionCall, string>;
}

/** One parsed call that answers at once, run once every check passed. Its reply is the wire result, in its own key order. */
export interface ImmediateExtensionCall {
  run(caller: Principal): Result<JsonObject, WireFailure>;
}

/**
 * One parsed call that waits on a seat or a screen before it answers (09-wire-protocol.md, Waiting
 * verbs). The core reads its deadline from the call's `timeoutMs` and hands it the waits, which end at
 * that deadline, when its connection drops, and when the daemon quiesces. It answers with its own reply
 * when a wait is met and when one ends at the deadline. A dropped connection hears nothing, and a
 * quiesce is answered by the core, so the call's answer to those two is never sent.
 */
export interface WaitingExtensionCall {
  wait(caller: Principal, waits: ExtensionWaits): Promise<Result<JsonObject, WireFailure>>;
}

/** A call either answers at once or waits; a call with `wait` is a waiting one. */
export type ExtensionCall = ImmediateExtensionCall | WaitingExtensionCall;

/**
 * What a waiting call may wait on, all of it bounded by the call's one deadline. Each wait looks at
 * once and then again on every change, and resolves with the first view `until` accepts. A wait the
 * call has not resolved when the call ends resolves then with the view it last saw. `until` runs inside
 * the daemon's own turn, so it only reads the view it is given, and a throw from it fails the call.
 */
export interface ExtensionWaits {
  /** Ends an extension's own event wait without sampling any seat or screen. */
  ended(): Promise<WaitEnding>;
  /** Waits until `until` accepts the seat's view, looked at again on every change to the seat's record. */
  seat(seat: SeatName, until: (view: SeatView) => boolean): Promise<WaitOutcome<SeatView>>;
  /** Waits until `until` accepts the screen's view, looked at again on every turn the screen is written, opened or closed. */
  screen(seat: SeatName, until: (view: ScreenView) => boolean): Promise<WaitOutcome<ScreenView>>;
}

/**
 * Why a wait ended before `until` accepted a view: the call's deadline passed, its connection dropped,
 * the daemon quiesced, or the call already answered.
 */
export type WaitEnding = "deadline" | "dropped" | "quiesced" | "answered";

export type WaitOutcome<View> =
  | { readonly kind: "met"; readonly view: View }
  | { readonly kind: "ended"; readonly ending: WaitEnding; readonly view: View };

/** A seat as a wait sees it: not in the registry, running, or exited and not yet reaped, as `list` shows it. */
export interface SeatView {
  readonly seat: SeatName;
  readonly state: "absent" | "running" | "exited";
  /** Undefined while the seat is absent or still spawning. */
  readonly pid: number | undefined;
  readonly episodeLabel: string | undefined;
  /** How it exited, once it has. */
  readonly exit: SeatExit | undefined;
}

/** A screen as a wait sees it: its text and that text's hash, or neither when the seat has no screen. */
export interface ScreenView {
  readonly seat: SeatName;
  readonly frame: string | undefined;
  readonly hash: ScreenHash | undefined;
}
