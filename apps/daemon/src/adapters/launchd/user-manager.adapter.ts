import type { UserManager } from "#features/daemon/user-manager.port.ts";

/*
 * The user's launchd, as the daemon asks it at its stop whether everything is stopping (.dev/plans/macos-support,
 * milestone 12). launchd cannot be asked that: it has no state like systemd's `stopping`. A reboot or a shutdown needs
 * no answer, since a changed boot identity restores interrupted seats whatever the daemon learned at its stop
 * (docs/cli-reference.md section 2.5). What is left is a logout with no reboot, and no state a user process can read
 * before its SIGTERM is known: the one discovery that could find one logs the Mac's user out, which has not been done.
 * So the answer is always false, which is the safe error. A wrong yes would end every seat at an ordinary daemon
 * restart; a wrong no, at a logout, leaves the seats stamped as after a holder's crash, resumed by `resume` or
 * `recover`. Nothing guesses from timing or from the parent's pid. The manager is never asked, so the call costs
 * nothing and never rejects.
 */

export function createUserManagerLaunchd(): UserManager {
  return { isStopping: (): Promise<boolean> => Promise.resolve(false) };
}
