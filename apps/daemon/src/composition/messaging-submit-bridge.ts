import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { inputComposerOf, inputKindOf } from "#features/harnesses/input-composer.policy.ts";
import { isDialogHolding } from "#features/harnesses/pane-dialog.policy.ts";
import type { LauncherWait, SubmitPort } from "#features/messaging/submit.port.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import type { SnapshotRow } from "#features/screen/screen.types.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import { INPUT_UNAVAILABLE, readInputLine, showsInputBox } from "#features/submit/input-line.policy.ts";
import type { SubmitService } from "#features/submit/submit.service.ts";
import type { InputCells } from "#features/submit/submit.types.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { InputKind } from "#kernel/input-box.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { launcherWaitOf, submitTo, takesPipeTurns } from "./pipe-turn-submit.ts";

/** The cells of a seat's frame, or none for a screen that cannot be read. */
function cellsOf(screens: ScreenService, seat: SeatName): readonly SnapshotRow[] {
  const cells = screens.readCells(seat);
  if (cells.ok) {
    return cells.value;
  }
  return [];
}

/** What messaging's view of submit is built from. */
export interface MessagingSubmitBridgeDeps {
  readonly seats: SeatService;
  readonly screens: ScreenService;
  readonly submit: SubmitService;
  /** The harness a seat runs, whose profile names the dialogs a paste is held behind and the input box it waits for. */
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  isDaemonReady(): boolean;
}

/**
 * Messaging's view of submit and the screen: the closed-loop submit as it is, the shell wall as seats keeps it, the
 * dialogs the seat's harness profile holds a paste behind, the input box it waits for and whether that input holds
 * text, read from its current frame. Every paste is paused once the daemon is no longer ready: a row's turn then
 * writes nothing, so the restart that follows a quiesce drives the row as this daemon found it, and a cycle already
 * running when the quiesce lands pastes nothing more. A daemon that is stopping is not a modal, so the pause neither
 * stamps a modal hold nor runs down its 20 s (docs/cli-reference.md section 4.5).
 */
export function createMessagingSubmitBridge(deps: MessagingSubmitBridgeDeps): SubmitPort {
  const { seats, screens } = deps;
  return {
    // Messaging holds the seat's input turn around the whole actuation, so the loop runs inside it.
    submit: (
      seat: SeatName,
      text: string,
      sent?: Parameters<SubmitPort["submit"]>[2],
    ): ReturnType<SubmitPort["submit"]> => submitTo(deps, seat, { text, sent }),
    isReconnecting: (seat: SeatName, episode: EpisodeId): boolean => {
      const run = seats.liveRun(seat);
      if (run === undefined) {
        return seats.exitedFacts(formatSeatId(episode))?.endReason === "faultTruncated";
      }
      if (run === episode || !seats.isPipeSeat(seat) || seats.pipes.inputs.isReady(seat)) {
        return false;
      }
      const address = parseSeatName(formatSeatId(episode));
      return address.ok && address.value !== seat && seats.seatOf(address.value) === seat;
    },
    sessionOf: (seat: SeatName, pinned: EpisodeId | undefined): EpisodeId | undefined =>
      seats.sessionSentTo(seat, pinned),
    liveRun: seats.liveRun,
    seatOf: seats.seatOf,
    isShellSeat: (seat: SeatName): boolean => seats.isShellSeat(seat),
    isPipeSeat: (seat: SeatName): boolean => seats.isPipeSeat(seat),
    takesPipeTurns: (seat: SeatName): boolean => takesPipeTurns(deps, seat),
    launcherWait: (seat: SeatName, session: EpisodeId | undefined): LauncherWait | undefined =>
      launcherWaitOf(seats.pipes.inputs, seat, session),
    isModalHeld: (seat: SeatName): boolean => {
      const profile = deps.harnessOf(seat);
      if (profile === undefined) {
        return false;
      }
      const frame = screens.readFrame(seat);
      return frame.ok && isDialogHolding(frame.value.frame, profile);
    },
    isInputShown: (seat: SeatName): boolean => {
      const profile = deps.harnessOf(seat);
      const frame = screens.readFrame(seat);
      if (!frame.ok) {
        return true;
      }
      if (profile?.inputBox !== undefined) {
        return showsInputBox(frame.value.frame, profile.inputBox);
      }
      const composer = inputComposerOf(profile);
      // Whether the text it holds is dim is asked by `holdsDraft`; here it only has to be drawn.
      const drawn = { box: undefined, composer, readCells: (): InputCells => cellsOf(screens, seat) };
      return composer === undefined || readInputLine(frame.value.frame, drawn) !== INPUT_UNAVAILABLE;
    },
    holdsDraft: (seat: SeatName): boolean => deps.submit.holdsDraft(seat),
    inputKind: (seat: SeatName): InputKind => inputKindOf(deps.harnessOf(seat)),
    screenHasStyles: (seat: SeatName): boolean | undefined => {
      const cells = cellsOf(screens, seat);
      if (cells.every((row) => row.length === 0)) {
        return undefined;
      }
      return cells.some((row) => row.some((cell) => !cell.style.isDefault));
    },
    isPaused: (): boolean => !deps.isDaemonReady(),
  };
}
