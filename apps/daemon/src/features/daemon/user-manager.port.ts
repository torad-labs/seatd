/**
 * The user's service manager, which the daemon asks at its stop whether the manager is stopping as a whole:
 * a reboot, a shutdown or the user's logout, which stops the terminal holder and every seat's scope beside
 * the daemon (docs/cli-reference.md section 2.5).
 */
export interface UserManager {
  /** Whether the manager is stopping as a whole. It never rejects, and answers false when it cannot tell. */
  isStopping(): Promise<boolean>;
}
