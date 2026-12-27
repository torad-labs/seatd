import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { ScreenStateArguments, ScreenStateResult } from "@seatd/protocol/verb-screen-state";
import { invalidSeatNameFailure, screenGoneFailure } from "@seatd/protocol/wire-refusals";
import type { Result } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { NoScreen, SnapshotRow } from "./screen.types.ts";
import type { ScreenStateClassifier } from "./screen-state.port.ts";
import type { ScreenStateReading } from "./screen-state.types.ts";
import { styledScreenText } from "./styled-screen.policy.ts";

interface ScreenStatePorts {
  readonly screenStates: ScreenStateClassifier;
  readonly screens: {
    readCells(seat: SeatName): Result<readonly SnapshotRow[], NoScreen>;
  };
}

function stateReply(reading: ScreenStateReading): Promise<VerbReply> {
  const result: ScreenStateResult = { state: reading.state };
  return Promise.resolve({ kind: "reply", result: { ...result } });
}

function runScreenState(
  context: VerbContext<ScreenStatePorts>,
  args: ScreenStateArguments,
): Promise<VerbReply> {
  const { screenStates, screens } = context.features;
  if ("provider" in args) {
    return stateReply(screenStates.classify(args.frame, { provider: args.provider }));
  }
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const cells = screens.readCells(seat.value);
  if (!cells.ok) {
    return Promise.resolve({ kind: "refused", failure: screenGoneFailure(args.seat) });
  }
  return stateReply(screenStates.classify(styledScreenText(cells.value), { seat: seat.value }));
}

export function screenStateVerbs(features: ScreenStatePorts): {
  readonly screenState: VerbHandler<ScreenStateArguments, VerbReply>;
} {
  return { screenState: handlerOf(features, { run: runScreenState }) };
}

export type { ScreenStatePorts };
