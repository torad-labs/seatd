import { createManualClock } from "@seatd/host/manual-clock.memory";
import { type ManagerState, type UserManagerWorld, userManagerContract } from "./user-manager.contract.ts";
import { createUserManagerMemory, type UserManagerMemory } from "./user-manager.memory.ts";
import type { UserManager } from "./user-manager.port.ts";

/** The limit the memory manager is given for a question it holds, short so the suite is quick. */
const LIMIT_MS = 50;

function memoryWorld(): UserManagerWorld {
  const clock = createManualClock();
  const managers: UserManagerMemory[] = [];
  const made = (staged: UserManagerMemory): UserManagerMemory => {
    managers.push(staged);
    return staged;
  };
  return {
    limitMs: LIMIT_MS,
    now: (): number => clock.monotonicMs(),
    pass: (ms: number): Promise<void> => {
      clock.advance(ms);
      return Promise.resolve();
    },
    unmanaged: (): Promise<UserManager> =>
      Promise.resolve(made(createUserManagerMemory({ isManaged: false }))),
    managed: (state: ManagerState): Promise<UserManager> => {
      const staged = made(createUserManagerMemory({ limit: { ms: LIMIT_MS, clock } }));
      if (state === "stoppingEverything") {
        staged.beginStop();
      }
      if (state === "silent") {
        staged.hold();
      }
      if (state === "unreachable") {
        staged.cut();
      }
      return Promise.resolve(staged);
    },
    asked: (): Promise<number> => Promise.resolve(managers.reduce((sum, each) => sum + each.asked, 0)),
    end: (): Promise<void> => {
      for (const each of managers) {
        each.release();
      }
      return Promise.resolve();
    },
  };
}

userManagerContract("in memory", memoryWorld, { canStageStoppingEverything: true });
