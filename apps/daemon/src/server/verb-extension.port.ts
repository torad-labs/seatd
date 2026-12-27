import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { BindingMode, TargetRelation, VerbAccess } from "@seatd/protocol/verb-spec";
import type { ScreenHash } from "#features/screen/screen.types.ts";
import type { SeatExit } from "#features/seats/seat.types.ts";
import type { Principal } from "#kernel/principal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * What the server needs from an extension that serves verbs (docs/architecture.md section 6.3).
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

/**
 * Who may call an extension's verb, written on the verb as a core verb's is on its row of the protocol's table.
 * `callers` opens it to the host, every role and every seat, to the host alone, or to a running seat alone, which
 * asks about itself. No extension verb is open to an attach token, and the browser gateway, which forwards only verbs
 * of the protocol's table, never forwards one.
 */
export type ExtensionAccess =
  | {
      readonly callers: "hostOnly";
      readonly attach: "never";
      readonly mode: "admin";
      readonly targetRelations: readonly ["host"];
    }
  | {
      readonly launcher?: "meter";
      readonly callers: Exclude<VerbAccess["callers"], "hostOnly"> | "seatOnly";
      readonly attach: "never";
      readonly mode: BindingMode;
      readonly targetRelations: readonly TargetRelation[];
      readonly isRealmFiltered?: true;
    };

export interface ExtensionVerb {
  /** Who may call it. A caller it is closed to hears PRINCIPAL_DENIED before its arguments are parsed. */
  readonly access: ExtensionAccess;
  /** Operations that additionally require the verified local owner, not just a host credential. */
  requiresOwner?(args: JsonObject | undefined): boolean;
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
 * One parsed call that waits on a seat or a screen before it answers (docs/agent-integration.md, Waiting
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

/**
 * A seat as a wait sees it: not there, starting, running, or exited and not yet reaped. It is `starting` from its
 * admission until its launch answers, and `absent` once that launch has failed, even while its process is still reaped.
 */
export interface SeatView {
  readonly seat: SeatName;
  readonly state: "absent" | "starting" | "running" | "exited";
  /** Undefined while the seat is absent or starting. */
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
