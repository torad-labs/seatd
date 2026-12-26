import type { SeatName } from "./seat-name.ts";

/*
 * Why a live seat's terminal did not take a write, and what that leaves in the terminal (20-terminal-holder.md). The
 * seats feature decides the refusal; submit, the declarations' wake turn, the wire answers and (through the
 * composition's turn entry) messaging read it. One definition keeps "nothing was typed, a resend is safe" from being
 * decided differently on each path.
 */

/**
 * Why a terminal did not take bytes written for it. Every reason but `holderLost` is known before anything was sent:
 * `holderUnreachable` (no connection to the terminal holder just now), `holderBacklogged` (the holder is not reading
 * and the input already queued for it is at its limit), `holderDetached` (this daemon's connection to the holder is
 * ending or ended), `terminalClosed` (the terminal is closed or its process ended), `tooLarge` (more than one frame
 * holds). `holderLost` is not known: the connection failed while the bytes were being handed over, so some, all or
 * none may have reached the terminal.
 */
export type InputRefusal =
  | "holderUnreachable"
  | "holderBacklogged"
  | "holderDetached"
  | "holderLost"
  | "terminalClosed"
  | "tooLarge";

/**
 * Whether the terminal may take the same bytes later: only its holder was out of reach. A closed terminal and text no
 * frame can hold stay refused.
 */
export function isPassingRefusal(reason: InputRefusal): boolean {
  return reason === "holderUnreachable" || reason === "holderBacklogged" || reason === "holderDetached";
}

/**
 * The seat is live but its terminal did not take the bytes, and nothing will send them later. Writes the terminal took
 * before this one stay typed; `refusalEffect` says whether any of the request may be in the terminal.
 */
export interface SeatInputRefused {
  readonly kind: "inputRefused";
  readonly seat: SeatName;
  readonly reason: InputRefusal;
}

/**
 * What a refused write leaves in the terminal. `untyped`: nothing of this request reached it, so the caller may send
 * it again. `uncertain`: earlier writes of the request were taken, or the handoff itself failed (`holderLost`), so
 * part of it may already be typed; nothing sends it again blindly, and the caller reads the terminal first.
 */
export type RefusalEffect = "untyped" | "uncertain";

/** `hasTyped` says whether the terminal took an earlier write of the same request. */
export function refusalEffect(reason: InputRefusal, hasTyped: boolean): RefusalEffect {
  if (hasTyped || reason === "holderLost") {
    return "uncertain";
  }
  return "untyped";
}
