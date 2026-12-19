import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { AskWaiters } from "./seat-pipe-ask.service.ts";
import type { PipeInputs, PipeInputsDeps } from "./seat-pipe-input.types.ts";

type InputTargets = Pick<
  PipeInputs,
  | "target"
  | "targetSnapshot"
  | "targetForGeneration"
  | "isTargetPending"
  | "launcherRefusal"
  | "adoptedReplacing"
  | "beganReplacing"
  | "endedReplacing"
  | "clearedReplacing"
>;

function createInputTargets(
  runningOf: PipeInputsDeps["runningOf"],
  waiters: AskWaiters,
  goneAfterMs: number,
): InputTargets {
  return {
    target: (seat: SeatName): PipeTarget | undefined => waiters.targetOf(seat, runningOf(seat)?.token),
    targetSnapshot: (seat: SeatName) => waiters.snapshot(seat, runningOf(seat)?.token),
    targetForGeneration: (seat: SeatName, generation: number) =>
      waiters.lookup(seat, runningOf(seat)?.token, { generation }),
    isTargetPending: (seat: SeatName): boolean => {
      const running = runningOf(seat);
      return running !== undefined && waiters.isTargetPending(seat, running.token);
    },
    launcherRefusal: (
      seat: SeatName,
    ): { readonly reason: string; readonly failureKind: "launcher-not-asking" } | undefined => {
      const running = runningOf(seat);
      if (running === undefined) {
        return undefined;
      }
      return waiters.livenessRefusal(seat, { token: running.token, goneAfterMs });
    },
    adoptedReplacing: (
      seat: SeatName,
      token: string,
      options: { readonly replacement?: number | undefined },
    ): void => waiters.adoptedReplacing(seat, token, options),
    beganReplacing: (
      seat: SeatName,
      token: string,
      options: { readonly replacement?: number | undefined },
    ): void => waiters.beganReplacing(seat, token, options),
    endedReplacing: (
      seat: SeatName,
      token: string,
      options: { readonly replacement?: number | undefined },
    ): void => waiters.endedReplacing(seat, token, options),
    clearedReplacing: (seat: SeatName, token: string): void => waiters.clearedReplacing(seat, token),
  };
}

export type { InputTargets };
export { createInputTargets };
