import { Database } from "bun:sqlite";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";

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

function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Takes the folder's upgrade lock without waiting, or says another run holds it. */
/** Delay between lock attempts. Never keep a SQLite handle open during this pause. */
const NEXT_WRITER_MS = 200;
async function waitForWriter(): Promise<void> {
  await Bun.sleep(NEXT_WRITER_MS);
}

function takeUpgradeLock(folder: string): Result<UpgradeLock, LockRefusal> {
  let database: Database;
  try {
    database = new Database(`${folder}/${LOCK_FILE}`, { create: true });
  } catch (error: unknown) {
    return err({ kind: "unavailable", reason: reasonOf(error) });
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
    return err({ kind: "unavailable", reason: reasonOf(error) });
  }
  return ok({
    release: (): void => {
      database.run("ROLLBACK");
      database.close();
    },
  });
}

export type { LockRefusal, UpgradeLock };
export { LOCK_FILE, takeUpgradeLock, waitForWriter };
