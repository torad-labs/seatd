import type { Clock } from "#kernel/clock.port.ts";
import type { UserManager } from "./user-manager.port.ts";

/** A user manager in memory, which a test stops and whose answers it can hold while it acts. */
export interface UserManagerMemory extends UserManager {
  /** The manager begins stopping as a whole: every answer from now on says so. */
  beginStop(): void;
  /** Every question from now on waits for `release`, so a test can act while the daemon waits on the answer. */
  hold(): void;
  /** Answers every question held, as the manager stands now, and stops holding. */
  release(): void;
  /** The manager can no longer be reached: no question reaches it, and every answer is false. */
  cut(): void;
  /** How many questions wait on `release` now. */
  readonly held: number;
  /** How many questions reached the manager. */
  readonly asked: number;
}

export interface UserManagerMemoryOptions {
  /** False, the daemon runs under no manager: nothing is asked, and the answer is false. Absent, it does. */
  readonly isManaged?: boolean;
  /** How long a held question waits, on `clock`, before it answers false, as an adapter's limit does. Absent, until
   * `release`. */
  readonly limit?: { readonly ms: number; readonly clock: Clock };
}

/** A user manager that runs until a test begins its stop. */
export function createUserManagerMemory(options: UserManagerMemoryOptions = {}): UserManagerMemory {
  let isStopping = false;
  let isHolding = false;
  let isCut = false;
  const count = { asked: 0 };
  const waiting: (() => void)[] = [];
  const held = (): Promise<boolean> =>
    new Promise((resolve) => {
      const answer = (): void => resolve(isStopping);
      waiting.push(answer);
      options.limit?.clock.setTimer(options.limit.ms, () => {
        waiting.splice(waiting.indexOf(answer), 1);
        resolve(false);
      });
    });
  return {
    isStopping: (): Promise<boolean> => {
      if (options.isManaged === false || isCut) {
        return Promise.resolve(false);
      }
      count.asked += 1;
      if (!isHolding) {
        return Promise.resolve(isStopping);
      }
      return held();
    },
    beginStop: (): void => {
      isStopping = true;
    },
    hold: (): void => {
      isHolding = true;
    },
    release: (): void => {
      isHolding = false;
      for (const answer of waiting.splice(0)) {
        answer();
      }
    },
    cut: (): void => {
      isCut = true;
    },
    get held(): number {
      return waiting.length;
    },
    get asked(): number {
      return count.asked;
    },
  };
}
