import { type UserManagerWorld, userManagerContract } from "#features/daemon/user-manager.contract.ts";
import type { UserManager } from "#features/daemon/user-manager.port.ts";
import { createUserManagerLaunchd } from "./user-manager.adapter.ts";

/*
 * launchd's user manager, which asks nothing and answers false (user-manager.adapter.ts says why). Nothing it does
 * depends on the host, so it runs everywhere. A world cannot stage launchd stopping everything: only a logout does.
 */

/** launchd is never asked, so its limit is nothing. */
const LIMIT_MS = 0;

function launchdWorld(): UserManagerWorld {
  return {
    limitMs: LIMIT_MS,
    now: (): number => performance.now(),
    pass: (): Promise<void> => Promise.resolve(),
    unmanaged: (): Promise<UserManager> => Promise.resolve(createUserManagerLaunchd()),
    managed: (): Promise<UserManager> => Promise.resolve(createUserManagerLaunchd()),
    asked: (): Promise<number> => Promise.resolve(0),
    end: (): Promise<void> => Promise.resolve(),
  };
}

userManagerContract("macOS, launchd, which cannot be asked", launchdWorld, {
  canStageStoppingEverything: false,
});
