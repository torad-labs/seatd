import type { CaptureArguments } from "@seatd/protocol/verb-capture";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { ReadScreenArguments } from "@seatd/protocol/verbs-seat-input";
import type { SeatArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import { invalidSeatNameFailure, renderScreenHash, screenGoneFailure } from "@seatd/protocol/wire-refusals";
import type { Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { NoScreen, ScreenCapture, ScreenText, SnapshotRow } from "./screen.types.ts";
import { styledScreenText } from "./styled-screen.policy.ts";

type ScreenContext = VerbContext<ScreenVerbPorts>;

function runCapture(context: ScreenContext, args: CaptureArguments): Promise<VerbReply> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const captured = context.features.screens.capture(seat.value, args.lines);
  if (!captured.ok) {
    return Promise.resolve({ kind: "refused", failure: screenGoneFailure(args.seat) });
  }
  return Promise.resolve({
    kind: "reply",
    result: { text: captured.value.text, isTruncated: captured.value.isTruncated },
  });
}

function runReadScreen(context: ScreenContext, args: ReadScreenArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const reading = features.screens.readFrame(seat.value);
  if (!reading.ok) {
    return Promise.resolve({ kind: "refused", failure: screenGoneFailure(args.seat) });
  }
  const hash = renderScreenHash(reading.value.hash);
  if (args.sinceHash !== undefined && args.sinceHash === hash) {
    return Promise.resolve({ kind: "reply", result: { unchanged: true, hash } });
  }
  return Promise.resolve({ kind: "reply", result: { frame: reading.value.frame, hash } });
}

/**
 * The visible screen with an SGR wherever its style changes, as `tmux capture-pane -p -e` prints a pane, and the
 * hash of the plain frame read in the same turn, so a caller can match it to a `readScreen`.
 */
function runReadStyledScreen(context: ScreenContext, args: SeatArguments): Promise<VerbReply> {
  const { screens } = context.features;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const reading = screens.readFrame(seat.value);
  const cells = screens.readCells(seat.value);
  if (!(reading.ok && cells.ok)) {
    return Promise.resolve({ kind: "refused", failure: screenGoneFailure(args.seat) });
  }
  return Promise.resolve({
    kind: "reply",
    result: { text: styledScreenText(cells.value), hash: renderScreenHash(reading.value.hash) },
  });
}

/** The screen block: one seat's screen as text. It needs the frame a seat's screen holds now, and its cells. */
export interface ScreenVerbPorts {
  readonly screens: {
    readFrame(seat: SeatName): Result<ScreenText, NoScreen>;
    readCells(seat: SeatName): Result<readonly SnapshotRow[], NoScreen>;
    capture(seat: SeatName, lines: number): Result<ScreenCapture, NoScreen>;
  };
}

/** The screen block's verbs, keyed by the protocol table's names. */
export interface ScreenVerbs {
  readonly capture: VerbHandler<CaptureArguments, VerbReply>;
  readonly readScreen: VerbHandler<ReadScreenArguments, VerbReply>;
  readonly readStyledScreen: VerbHandler<SeatArguments, VerbReply>;
}

export function screenVerbs(features: ScreenVerbPorts): ScreenVerbs {
  return {
    readScreen: handlerOf(features, { run: runReadScreen }),
    capture: handlerOf(features, { run: runCapture }),
    readStyledScreen: handlerOf(features, { run: runReadStyledScreen }),
  };
}
