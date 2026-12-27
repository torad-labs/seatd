import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { PipeAsk, PipeInputs, PipeInputsDeps, PipeTakeResult } from "./seat-pipe-input.types.ts";

/*
 * Which of seatd's messages each pipe seat's program said it began (docs/harness-profiles.md section 14), as its launcher
 * reports them on its asks. They are kept for the seat's running process, by its token, and let go when it ends.
 */

interface BegunMessages {
  readonly token: string;
  readonly uuids: Set<string>;
}

/** The pipe inputs with the messages the launchers said their programs began. */
function withBegunMessages(
  runningOf: PipeInputsDeps["runningOf"],
  inputs: Omit<PipeInputs, "hasBegun">,
): PipeInputs {
  const begun = new Map<SeatName, BegunMessages>();
  return {
    ...inputs,
    hasBegun: (seat: SeatName, uuid: string): boolean => begun.get(seat)?.uuids.has(uuid) === true,
    takeInput: (seat: SeatName, ask: PipeAsk): Promise<Result<PipeTakeResult, string>> => {
      const { token, begunMessage } = ask;
      if (begunMessage !== undefined && runningOf(seat)?.token === token) {
        const known = begun.get(seat) ?? { token, uuids: new Set<string>() };
        known.uuids.add(begunMessage);
        begun.set(seat, known);
      }
      return inputs.takeInput(seat, ask);
    },
    onSeatEnded: (seat: SeatName, token: string): void => {
      if (begun.get(seat)?.token === token) {
        begun.delete(seat);
      }
      inputs.onSeatEnded(seat, token);
    },
  };
}

export { withBegunMessages };
