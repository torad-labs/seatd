import { ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type AskWaiters, EMPTY_INPUT } from "./seat-pipe-ask.service.ts";
import type { PipeControlQueue } from "./seat-pipe-control-queue.service.ts";
import type { PipeAsk, PipeInputs, PipeInputsDeps, PipeTakeResult } from "./seat-pipe-input.types.ts";

/*
 * Tells a pipe seat's launcher that a seat its program started began, changed activity or ended, so the launcher reads
 * the roster when that happens rather than on a clock (docs/architecture.md). Only a launcher that asked for the news
 * (`child-seats-changed`) hears it, so a launcher of an earlier build is sent nothing new.
 *
 * The news is kept for the seat's running process, by its token, until an answer it reads carries it, whether or not
 * that process has asked for it yet: a launcher reads the roster when it connects and asks after, and a change between
 * the two is not lost. An ask held when news comes is answered at once if its process asked for the news, and an ask
 * that comes after and asks for it is answered at once with it, even after a reconnect that took longer than the
 * daemon waits to call a launcher ready. Only an ask that lists `child-seats-changed` is ever sent it. A control
 * report's reply and an answer to a connection lost by then are not read, so they never carry it. A new process under
 * the seat starts from the roster and is owed nothing of the old one's, and a process's news is let go when it ends.
 */

interface NudgeLanes {
  readonly waiters: Pick<AskWaiters, "wake">;
  readonly runningOf: PipeInputsDeps["runningOf"];
  readonly controls: Pick<PipeControlQueue, "hasCapability">;
}

/** Whether `token`'s process has asked for the news, so an ask it holds is answered early with it. */
function hasAskedForNews(lanes: NudgeLanes, seat: SeatName, token: string): boolean {
  return lanes.controls.hasCapability(seat, { token, capability: "child-seats-changed" });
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
function withChildNudges(
  lanes: NudgeLanes,
  inputs: Omit<PipeInputs, "childSeatsChanged" | "hasBegun">,
): Omit<PipeInputs, "hasBegun"> {
  const owed = new Map<SeatName, string>();
  return {
    ...inputs,
    childSeatsChanged: (seat: SeatName): void => {
      const token = lanes.runningOf(seat)?.token;
      if (token === undefined) {
        return;
      }
      owed.set(seat, token);
      if (hasAskedForNews(lanes, seat, token)) {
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
