import { type PipeTimer, SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";

/*
 * The translator's one timer port: the clock its waits run on. Production uses the system clock; the generated model
 * and the services' own tests give a manual one, which moves only when they advance it.
 */

interface TimerDeps {
  /** The clock the session's waits run on: the system's when none is given; tests move a manual one. */
  readonly turnTimer?: PipeTimer | undefined;
}

interface TimerWait {
  readonly done: Promise<void>;
  cancel(): void;
}

function timerOf(deps: TimerDeps): PipeTimer {
  return deps.turnTimer ?? SYSTEM_TIMER;
}

/** Waits on `timer` for `milliseconds`: the promise resolves when it fires, and `cancel` stops it sooner. */
function waitOnTimer(timer: PipeTimer, milliseconds: number): TimerWait {
  const wait = Promise.withResolvers<void>();
  const cancel = timer.after(milliseconds, (): void => wait.resolve());
  return { done: wait.promise, cancel };
}

async function sleepOnTimer(timer: PipeTimer, milliseconds: number): Promise<void> {
  await waitOnTimer(timer, milliseconds).done;
}

export { sleepOnTimer, timerOf, waitOnTimer };
