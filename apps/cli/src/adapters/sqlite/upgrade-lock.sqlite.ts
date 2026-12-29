import { Database } from "bun:sqlite";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { codeOf, messageOf } from "@seatd/protocol/thrown-error";

/*
 * One `seatd upgrade` at a time per installed folder. The lock is SQLite's exclusive lock on a small file in the
 * folder, held from before anything is fetched until the run ends. The operating system drops it when the process
 * ends however it ends (killed, out of memory, the machine losing power), so a run that died never blocks the next.
 * The file itself stays, empty, and is taken again by the next run.
 */

const LOCK_FILE = ".seatd-upgrade.lock";

/** The lock this run holds; releasing it lets the next run in. */
interface UpgradeLock {
  release(): void;
}

/** Why the lock was not taken: another run holds it, or the folder would not hold the lock's file, and why. */
type LockRefusal = { readonly kind: "held" } | { readonly kind: "unavailable"; readonly reason: string };

/** Takes the folder's upgrade lock without waiting, or says another run holds it. */
function takeUpgradeLock(folder: string): Result<UpgradeLock, LockRefusal> {
  let database: Database;
  try {
    database = new Database(`${folder}/${LOCK_FILE}`, { create: true });
  } catch (error: unknown) {
    return err({ kind: "unavailable", reason: messageOf(error) });
  }
  try {
    // Return to the event loop between attempts so a waiting client can be interrupted.
    database.run("PRAGMA busy_timeout = 0");
    database.run("BEGIN EXCLUSIVE");
  } catch (error: unknown) {
    database.close();
    if (codeOf(error) === "SQLITE_BUSY") {
      return err({ kind: "held" });
    }
    return err({ kind: "unavailable", reason: messageOf(error) });
  }
  return ok({
    release: (): void => {
      database.run("ROLLBACK");
      database.close();
    },
  });
}

export type { LockRefusal, UpgradeLock };
export { LOCK_FILE, takeUpgradeLock };
