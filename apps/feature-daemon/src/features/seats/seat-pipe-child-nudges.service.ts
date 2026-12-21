import { ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type AskWaiters, EMPTY_INPUT } from "./seat-pipe-ask.service.ts";
import type { PipeAsk, PipeInputs, PipeTakeResult } from "./seat-pipe-input.types.ts";

/*
 * Tells a pipe seat's launcher that a seat its program started began, changed activity or ended, so the launcher reads
 * the roster when that happens rather than on a clock (32-pipe-seats.md). The news is kept for the seat until an answer
 * carries it: an ask held when it comes is answered at once, and an ask that comes after is answered at once with it,
 * whatever else that answer carries. Kept news of a launcher that ended reaches the next one, which reads the roster
 * once more than it needed to, and nothing else.
 */

/**
 * The pipe inputs with the news of the seats each program started: `childSeatsChanged` keeps it for a launcher that
 * asked for it, and `takeInput` answers with it.
 */
function withChildNudges(
  waiters: Pick<AskWaiters, "wake">,
  inputs: Omit<PipeInputs, "childSeatsChanged">,
): PipeInputs {
  const owed = new Set<SeatName>();
  return {
    ...inputs,
    childSeatsChanged: (seat: SeatName): void => {
      if (inputs.hasCapability(seat, "child-seats-changed")) {
        owed.add(seat);
        waiters.wake(seat, EMPTY_INPUT);
      }
    },
    takeInput: async (seat: SeatName, ask: PipeAsk): Promise<Result<PipeTakeResult, string>> => {
      const taken = inputs.takeInput(seat, ask);
      // An ask held while news waits is answered at once: the take above has just put it on hold.
      if (owed.has(seat)) {
        waiters.wake(seat, EMPTY_INPUT);
      }
      const answer = await taken;
      if (!(answer.ok && owed.delete(seat))) {
        return answer;
      }
      return ok({ ...answer.value, childSeatsChanged: true });
    },
  };
}

export { withChildNudges };
