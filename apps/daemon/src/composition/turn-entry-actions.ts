import type { TurnEntryRequest, TurnErase, TurnInterrupt } from "#features/messaging/turn-entry.port.ts";
import { isPasteMarkerOf } from "#features/submit/paste-echo.policy.ts";
import type { SeatKeyboard } from "#features/submit/seat-keyboard.port.ts";
import { createTurnEntryService, type TurnEntryService } from "#features/submit/turn-entry.service.ts";
import { splitTurnText } from "#features/submit/turn-pieces.policy.ts";
import { squeezed } from "#kernel/input-box.ts";
import { type InputRefusal, refusalEffect } from "#kernel/input-refusal.ts";
import { err } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { Bridge } from "./turn-bridge-state.ts";
import { boxOf, frameOf, isWorking, pastedTextOf, ruleOf, type TurnFrame, viewOf } from "./turn-frame.ts";

const encoder = new TextEncoder();

/** What to erase: a whole text, or the first `typedPieces` pieces of it that an interrupted entry left in the box. */
interface EraseOf {
  readonly text: string;
  readonly typedPieces?: number | undefined;
}

/**
 * The text in the box that erasing may take: what the message is, or the pieces of it typed so far, cut by the rule
 * the screen gives now, as the entry that resumes them cuts it.
 */
function eraseTarget(turn: TurnFrame, of: EraseOf): string {
  const rule = ruleOf(turn);
  const text = pastedTextOf(turn, of.text);
  if (of.typedPieces === undefined || rule === undefined) {
    return text;
  }
  const pieces = splitTurnText(text, rule) ?? [text];
  return pieces.slice(0, of.typedPieces).join("");
}

/** What the terminal did with the keys of one entry: how many writes it took, and why it refused one, if it did. */
interface KeysTaken {
  accepted: number;
  refusal: InputRefusal | undefined;
}

/**
 * The entry service for one request: its keyboard refuses every key once the request's queue has closed, so an entry
 * that waited behind the input gate while its queue ended types nothing when the gate frees, and one under way
 * sends no further key, Enter included. `taken` says what the terminal did with the keys that were sent.
 */
function serviceFor(
  bridge: Bridge,
  request?: TurnEntryRequest,
): { service: TurnEntryService; taken: KeysTaken } {
  const taken: KeysTaken = { accepted: 0, refusal: undefined };
  const { deps } = bridge;
  const service = createTurnEntryService({
    keyboard: {
      sendBytes: (seat: SeatName, bytes: Uint8Array): ReturnType<SeatKeyboard["sendBytes"]> => {
        if (request?.signal.aborted || request?.isCurrent?.() === false) {
          return err({ kind: "seatGone", seat });
        }
        const sent = deps.seats.writeNow(seat, bytes);
        if (sent.ok) {
          taken.accepted += 1;
        } else if (sent.error.kind === "inputRefused") {
          taken.refusal = sent.error.reason;
        }
        return sent;
      },
    },
    screen: bridge.screen,
    clock: deps.clock,
    limits: deps.limits,
  });
  return { service, taken };
}

function refusalReason(
  reason: InputRefusal,
  accepted = 0,
): "terminal-input-uncertain" | "terminal-input-refused" {
  if (refusalEffect(reason, accepted > 0) === "uncertain") {
    return "terminal-input-uncertain";
  }
  return "terminal-input-refused";
}

function notErased(detail: string): TurnErase {
  return { kind: "notErased", detail };
}

function interruptRefusal(reason: string): TurnInterrupt {
  return { kind: "refused", reason };
}

async function eraseExact(bridge: Bridge, seat: SeatName, of: EraseOf): Promise<TurnErase> {
  const turn = frameOf(bridge.deps.screens, seat, bridge.deps.harnessOf(seat));
  if (turn === undefined || bridge.deps.seats.summary(seat) === undefined) {
    return { kind: "seatGone" };
  }
  if (viewOf(turn) !== "clear") {
    return notErased("a dialog is open, or the box is not drawn: no key is sent");
  }
  const shown = boxOf(bridge.deps.screens, seat, turn);
  const target = eraseTarget(turn, of);
  const isSame = shown.kind === "text" && squeezed(shown.text) === squeezed(target);
  const isPartialEnd =
    shown.kind === "text" && shown.isPartial && squeezed(target).endsWith(squeezed(shown.text));
  // A program whose pastes are not cut may show the text as its own marker.
  const isMarker =
    ruleOf(turn) === undefined &&
    shown.kind === "text" &&
    isPasteMarkerOf(shown.text, { text: target, echoPattern: turn.box.echoPattern });
  if (!(isSame || isPartialEnd || isMarker)) {
    return notErased("the box holds more than that text");
  }
  const { service, taken } = serviceFor(bridge);
  const erased = await service.eraseInHeldTurn(seat, target);
  if (taken.refusal !== undefined) {
    return notErased(refusalReason(taken.refusal, taken.accepted));
  }
  if (erased === "seatGone") {
    return { kind: "seatGone" };
  }
  if (erased === "erased") {
    return { kind: "erased" };
  }
  return notErased("the box did not read empty after the erase");
}

function interruptNow(bridge: Bridge, seat: SeatName): TurnInterrupt {
  const turn = frameOf(bridge.deps.screens, seat, bridge.deps.harnessOf(seat));
  if (turn === undefined || bridge.deps.seats.summary(seat) === undefined) {
    return interruptRefusal("seat-gone");
  }
  if (viewOf(turn) === "dialog") {
    return interruptRefusal("question-open");
  }
  const keys = turn.profile.interruptKeys;
  if (keys === undefined) {
    return interruptRefusal("no-interrupt");
  }
  if (!isWorking(turn)) {
    return interruptRefusal("not-working");
  }
  const sent = bridge.deps.seats.writeNow(seat, encoder.encode(keys));
  if (!sent.ok && sent.error.kind === "inputRefused") {
    return interruptRefusal(refusalReason(sent.error.reason));
  }
  if (!sent.ok) {
    return interruptRefusal("seat-gone");
  }
  return { kind: "sent" };
}

export { eraseExact, interruptNow, serviceFor };
