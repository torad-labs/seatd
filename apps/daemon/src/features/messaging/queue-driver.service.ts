import type { AnsweringState } from "./turn-queue-state.service.ts";

interface Driver extends AnsweringState {
  busy: Promise<void> | undefined;
  isDirty: boolean;
  isEnded: boolean;
}

/** Idle -> running; another arrival -> dirty; dirty -> another pass.
 * Publish ownership before entering the queue. Release in the same turn as the last dirty check,
 * not in a later promise reaction where a wake could still see the old owner. */
export function driveQueue<State extends Driver>(state: State, pass: (state: State) => Promise<void>): void {
  if (state.busy !== undefined) {
    state.isDirty = true;
    return;
  }
  const done = Promise.withResolvers<void>();
  state.busy = done.promise;
  async function drain(): Promise<void> {
    state.isDirty = false;
    try {
      await pass(state);
    } catch (error) {
      state.logger.error("the inbox could not take a message in", { seat: state.seat, error });
    }
    if (state.isDirty && !state.isEnded) {
      return drain();
    }
    state.busy = undefined;
  }
  void drain().then(done.resolve, done.reject);
}
