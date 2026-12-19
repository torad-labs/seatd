import type { PipeTimer } from "./pipe-timer.service.ts";

/*
 * A manual clock for the waits `seatd-pipe`'s control commands bound: time moves only when a test advances it, and
 * each timer due by then fires in the order it falls due.
 */

interface ManualPipeTimer extends PipeTimer {
  advance(milliseconds: number): void;
  /** How many timers are waiting to fire: what was set and neither fired nor cancelled. */
  pending(): number;
}

interface Due {
  readonly at: number;
  readonly order: number;
  fire(): void;
}

function firstDueBy(due: readonly Due[], until: number): Due | undefined {
  const [first] = due.filter((each) => each.at <= until).sort((a, b) => a.at - b.at || a.order - b.order);
  return first;
}

function isManualPipeTimer(timer: PipeTimer | undefined): timer is ManualPipeTimer {
  return timer !== undefined && "advance" in timer && "pending" in timer;
}

/** `timer` when it is a manual clock, else a new manual clock. */
function asManualPipeTimer(timer: PipeTimer | undefined, startAt = 0): ManualPipeTimer {
  if (isManualPipeTimer(timer)) {
    return timer;
  }
  return manualPipeTimer(startAt);
}

function manualPipeTimer(startAt = 0): ManualPipeTimer {
  let now = startAt;
  let order = 0;
  let due: Due[] = [];
  return {
    now: (): number => now,
    after: (milliseconds: number, fire: () => void): (() => void) => {
      order += 1;
      const entry: Due = { at: now + milliseconds, order, fire };
      due.push(entry);
      return (): void => {
        due = due.filter((each) => each !== entry);
      };
    },
    pending: (): number => due.length,
    advance: (milliseconds: number): void => {
      const until = now + milliseconds;
      let next = firstDueBy(due, until);
      while (next !== undefined) {
        const firing = next;
        due = due.filter((each) => each !== firing);
        now = firing.at;
        firing.fire();
        next = firstDueBy(due, until);
      }
      now = until;
    },
  };
}

export type { ManualPipeTimer };
export { asManualPipeTimer, manualPipeTimer };
