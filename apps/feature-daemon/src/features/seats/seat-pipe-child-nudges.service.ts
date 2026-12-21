import { ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type AskWaiters, EMPTY_INPUT } from "./seat-pipe-ask.service.ts";
import type { PipeControlQueue } from "./seat-pipe-control-queue.service.ts";
import type { PipeAsk, PipeInputs, PipeInputsDeps, PipeTakeResult } from "./seat-pipe-input.types.ts";

/*
 * Tells a pipe seat's launcher that a seat its program started began, changed activity or ended, so the launcher reads
 * the roster when that happens rather than on a clock (32-pipe-seats.md). Only a launcher that asked for the news
 * (`child-seats-changed`) hears it, so a launcher of an earlier build is sent nothing new.
 *
 * The news is kept for the process that asked for it, by its token, until an answer it reads carries it: an ask held
 * when it comes is answered at once, and one that comes after, from the same process, is answered at once with it,
 * even after a reconnect that took longer than the daemon waits to call a launcher ready. A control report's reply
 * and an answer to a connection already lost are not read, so they never carry it. A new process under the seat starts
 * from the roster and is owed nothing of the old one's; the news ends with the process.
 */

interface NudgeLanes {
  readonly waiters: Pick<AskWaiters, "wake">;
  readonly runningOf: PipeInputsDeps["runningOf"];
  readonly controls: Pick<PipeControlQueue, "hasCapability">;
}

/** The token of `seat`'s running process when that process asked for the news, whether or not it asks now. */
function askingTokenOf(lanes: NudgeLanes, seat: SeatName): string | undefined {
  const token = lanes.runningOf(seat)?.token;
  if (token !== undefined && lanes.controls.hasCapability(seat, { token, capability: "child-seats-changed" })) {
    return token;
  }
  return undefined;
}

/** Whether `ask`'s answer is read by a process the news is kept for: its own ask, not a report, and still connected. */
function readsNews(owedTo: string | undefined, ask: PipeAsk): boolean {
  return (
    owedTo === ask.token &&
    ask.isControlReport !== true &&
    ask.connectionLost?.aborted !== true &&
    ask.capabilities?.includes("child-seats-changed") === true
  );
}

/**
 * The pipe inputs with the news of the seats each program started: `childSeatsChanged` keeps it for a launcher that
 * asked for it, and `takeInput` answers with it.
 */
function withChildNudges(lanes: NudgeLanes, inputs: Omit<PipeInputs, "childSeatsChanged">): PipeInputs {
  const owed = new Map<SeatName, string>();
  return {
    ...inputs,
    childSeatsChanged: (seat: SeatName): void => {
      const token = askingTokenOf(lanes, seat);
      if (token !== undefined) {
        owed.set(seat, token);
        lanes.waiters.wake(seat, EMPTY_INPUT);
      }
    },
    takeInput: async (seat: SeatName, ask: PipeAsk): Promise<Result<PipeTakeResult, string>> => {
      const owedTo = owed.get(seat);
      if (owedTo !== undefined && owedTo !== lanes.runningOf(seat)?.token) {
        owed.delete(seat);
      }
      const taken = inputs.takeInput(seat, ask);
      // An ask held while news waits is answered at once: the take above has just put it on hold.
      if (readsNews(owed.get(seat), ask)) {
        lanes.waiters.wake(seat, EMPTY_INPUT);
      }
      const answer = await taken;
      if (!(answer.ok && readsNews(owed.get(seat), ask))) {
        return answer;
      }
      owed.delete(seat);
      return ok({ ...answer.value, childSeatsChanged: true });
    },
    onSeatEnded: (seat: SeatName, token: string): void => {
      if (owed.get(seat) === token) {
        owed.delete(seat);
      }
      inputs.onSeatEnded(seat, token);
    },
  };
}

export { withChildNudges };
