import type {
  TurnActivity,
  TurnEntry,
  TurnEntryAnswer,
  TurnEntryRequest,
  TurnErase,
  TurnEraseOptions,
  TurnInterrupt,
  TurnLook,
} from "#features/messaging/turn-entry.port.ts";
import type { SeatKeyboard } from "#features/submit/seat-keyboard.port.ts";
import { createTurnEntryService, type TurnEntryService } from "#features/submit/turn-entry.service.ts";
import { err } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { Bridge, TurnEntryBridgeDeps } from "./turn-bridge-state.ts";
import { eraseExact, interruptNow } from "./turn-entry-actions.ts";
import { settledOf } from "./turn-entry-outcome.ts";
import {
  activityOf,
  boxOf,
  frameOf,
  isWorking,
  rowsNeededOf,
  ruleOf,
  type TurnFrame,
  viewOf,
} from "./turn-frame.ts";
import { createTurnScreenBridge } from "./turn-screen-bridge.ts";

function refused(reason: string, detail?: string): Promise<TurnEntryAnswer> {
  return Promise.resolve({ kind: "refused", reason, detail });
}

/** A seat that takes no typed turn: a pipe seat, a shell seat, or a profile with no input box. */
function takesNoTurn(bridge: Bridge, seat: SeatName, turn: TurnFrame | undefined): boolean {
  const { seats } = bridge.deps;
  return seats.isPipeSeat(seat) || seats.isShellSeat(seat) || turn === undefined;
}

/** Whether the program has drawn its box since it started (or since this daemon took the seat over). */
function hasProgramDrawn(bridge: Bridge, seat: SeatName, turn: TurnFrame): boolean {
  const pid = bridge.deps.seats.summary(seat)?.pid;
  if (viewOf(turn) !== "boxHidden") {
    bridge.memory.boxSeenOf.set(seat, pid);
    return true;
  }
  return bridge.memory.boxSeenOf.get(seat) === pid && pid !== undefined;
}

/** A hold met before typing, which keeps what an earlier attempt left in the box: the pieces the caller says are there. */
function heldBefore(reason: string, resumeAt: number): TurnEntryAnswer {
  if (resumeAt > 0) {
    return { kind: "held", reason, typedPieces: resumeAt };
  }
  return { kind: "held", reason };
}

/** What nothing may be typed against: a dialog open, or no box drawn. Undefined when the frame is clear. */
function holdOf(
  bridge: Bridge,
  seat: SeatName,
  context: { readonly turn: TurnFrame; readonly resumeAt: number },
): TurnEntryAnswer | undefined {
  const { turn, resumeAt } = context;
  const view = viewOf(turn);
  if (view === "dialog") {
    return heldBefore("question-open", resumeAt);
  }
  if (view === "boxHidden") {
    let reason = "program-starting";
    if (hasProgramDrawn(bridge, seat, turn)) {
      reason = "box-not-shown";
    }
    return heldBefore(reason, resumeAt);
  }
  hasProgramDrawn(bridge, seat, turn);
  return undefined;
}

/** The steps of an entry before anything is typed; an answer ends it, no answer means every check passed. */
function checkBeforeTyping(
  bridge: Bridge,
  seat: SeatName,
  turn: TurnFrame | undefined,
  request: TurnEntryRequest,
): TurnEntryAnswer | undefined {
  const { text } = request;
  if (bridge.deps.seats.summary(seat) === undefined) {
    return { kind: "seatGone" };
  }
  if (turn === undefined || takesNoTurn(bridge, seat, turn)) {
    return { kind: "refused", reason: "no-input-box" };
  }
  const { continuationSuffix } = turn.box;
  if (continuationSuffix !== undefined && text.endsWith(continuationSuffix)) {
    return {
      kind: "refused",
      reason: "trailing-backslash",
      detail: `a message ending in ${continuationSuffix} would make Enter add a line break, not send it`,
    };
  }
  return holdOf(bridge, seat, { turn, resumeAt: request.resumeAt });
}

/** The prefix the program takes off the text's start without showing it, if the message starts with one. */
function hiddenPrefixOf(turn: TurnFrame, text: string): string {
  return turn.box.modePrefixes?.find((prefix) => text.startsWith(prefix)) ?? "";
}

/**
 * The entry service for one request: its keyboard refuses every key once the request's queue has closed, so an entry
 * that waited behind the input gate while its queue ended types nothing when the gate frees, and one under way
 * sends no further key, Enter included.
 */
function serviceFor(bridge: Bridge, request: TurnEntryRequest): TurnEntryService {
  const { deps } = bridge;
  return createTurnEntryService({
    keyboard: {
      sendBytes: (seat: SeatName, bytes: Uint8Array): ReturnType<SeatKeyboard["sendBytes"]> => {
        if (request.signal.aborted || request.isCurrent?.() === false) {
          return err({ kind: "seatGone", seat });
        }
        return deps.seats.writeNow(seat, bytes);
      },
    },
    screen: bridge.screen,
    clock: deps.clock,
    limits: deps.limits,
  });
}

async function enterTyped(
  bridge: Bridge,
  seat: SeatName,
  request: TurnEntryRequest,
): Promise<TurnEntryAnswer> {
  if (request.signal.aborted || request.isCurrent?.() === false) {
    return { kind: "seatGone" };
  }
  const turn = frameOf(bridge.deps.screens, seat, bridge.deps.harnessOf(seat));
  const stopped = checkBeforeTyping(bridge, seat, turn, request);
  if (stopped !== undefined || turn === undefined) {
    return stopped ?? { kind: "refused", reason: "no-input-box" };
  }
  const isSeatIdle = !isWorking(turn);
  const outcome = await serviceFor(bridge, request).enterInHeldTurn(seat, {
    text: request.text,
    fold: ruleOf(turn),
    settleMs: turn.box.pasteFold?.settleMs ?? 0,
    hiddenPrefix: hiddenPrefixOf(turn, request.text),
    resumeAt: request.resumeAt,
    onTyping: request.onTyping,
    onEnter: request.onEnter,
  });
  if (outcome.kind === "screenTooSmall") {
    return {
      kind: "refused",
      reason: "screen-too-small",
      detail: `a message with line breaks needs a screen of at least ${rowsNeededOf(turn.box)} rows`,
    };
  }
  return settledOf(outcome, isSeatIdle);
}

function lookAt(bridge: Bridge, seat: SeatName): TurnLook {
  const turn = frameOf(bridge.deps.screens, seat, bridge.deps.harnessOf(seat));
  if (turn === undefined || bridge.deps.seats.summary(seat) === undefined) {
    return { kind: "seatGone" };
  }
  let activity: TurnActivity = activityOf(turn);
  if (!hasProgramDrawn(bridge, seat, turn) || viewOf(turn) === "boxHidden") {
    activity = "unknown";
  }
  return { kind: "seen", box: boxOf(bridge.deps.screens, seat, turn), activity };
}

/**
 * The terminal adapter of TurnEntry, the one in use today (34-seat-inbox.md): it types a whole message into the
 * seat's input box as pastes and judges every result on the screen. Nothing is typed unless the frame shows the box
 * and no dialog; the seat's input gate is taken for each call that types; an Escape is sent only while the screen
 * shows the program working and no dialog.
 */
function createTurnEntryBridge(deps: TurnEntryBridgeDeps): TurnEntry {
  const screen = createTurnScreenBridge({ screens: deps.screens, harnessOf: deps.harnessOf });
  const bridge: Bridge = {
    deps,
    service: createTurnEntryService({
      keyboard: { sendBytes: (seat: SeatName, bytes: Uint8Array) => deps.seats.writeNow(seat, bytes) },
      screen,
      clock: deps.clock,
      limits: deps.limits,
    }),
    screen,
    memory: { boxSeenOf: new Map() },
  };
  return {
    enter: (seat: SeatName, request: TurnEntryRequest): Promise<TurnEntryAnswer> => {
      if (request.text.length === 0) {
        return refused("malformed", "the text is empty");
      }
      return deps.seatInput.exclusive(seat, () => enterTyped(bridge, seat, request));
    },
    look: (seat: SeatName): Promise<TurnLook> => Promise.resolve(lookAt(bridge, seat)),
    erase: (seat: SeatName, text: string, options?: TurnEraseOptions): Promise<TurnErase> =>
      deps.seatInput.exclusive(seat, () =>
        eraseExact(bridge, seat, { text, typedPieces: options?.typedPieces }),
      ),
    interrupt: (seat: SeatName): Promise<TurnInterrupt> =>
      deps.seatInput.exclusive(seat, () => Promise.resolve(interruptNow(bridge, seat))),
  };
}

export { createTurnEntryBridge };
