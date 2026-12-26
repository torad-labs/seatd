import { goBackOnEnd } from "./pipe-model-switch-answer.service.ts";
import type { SwitchState } from "./pipe-model-switch-swap.types.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import type { PipeChild } from "./pipe-run.types.ts";

/** Ends the session with the program it runs; a replacement that has not answered its switch goes back instead. */
function watchChild(state: SwitchState, child: PipeChild): void {
  void child.exited.then(
    (exit) => {
      const isRunning = (): boolean => child === state.current && !state.isSwitching;
      const end = (): void => {
        if (isRunning()) {
          state.onTerminal?.();
          state.finished.resolve(exit);
        }
      };
      // A replacement that ends before it answers its switch is taken as refusing it.
      if (isRunning() && !goBackOnEnd(state, end)) {
        end();
      }
    },
    (error: unknown) => {
      state.deps.err(`seatd-pipe: child exit watch failed: ${describeError(error)}`);
      if (child === state.current && !state.isSwitching) {
        state.onTerminal?.();
        state.finished.reject(error);
      }
    },
  );
}

export { watchChild };
