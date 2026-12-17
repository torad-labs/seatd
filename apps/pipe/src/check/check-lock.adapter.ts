import {
  makeFolderOnceSync,
  readTextSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { writePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";

/*
 * One run of a check at a time per root. The lock is a file made only if none is there, holding the holder's pid and
 * a token of its own. A lock whose holder died is taken over by exactly one run: a taker first makes a folder named
 * for that lock's token, which only one can make, and only then removes the dead lock and makes its own, again only
 * if none is there. A token is never reused, so a slow taker of an old lock finds the lock changed and refuses.
 */

interface LockHolder {
  readonly pid: number;
  readonly token: string;
}

/** The lock's place for one check under the root. */
function lockFileOf(root: string, harness: string): string {
  return `${root}/agent-checks/${harness}.lock`;
}

function holderOf(path: string): LockHolder | undefined {
  const [pid, token] = (readTextSync(path) ?? "").trim().split(" ");
  const holder = Number(pid);
  if (!(Number.isSafeInteger(holder) && holder > 0)) {
    return undefined;
  }
  return { pid: holder, token: token ?? String(holder) };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

/** Makes the lock if none is there; false when one is. */
function makeLock(path: string, me: LockHolder): boolean {
  try {
    writePrivateFileSync(path, new TextEncoder().encode(`${String(me.pid)} ${me.token}`));
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

/** Takes over a lock whose holder `dead` died, if this caller is the one to; false when another is, or did. */
function takeOver(path: string, input: { readonly me: LockHolder; readonly dead: LockHolder }): boolean {
  const taking = `${path}.taking-${input.dead.token}`;
  if (!makeFolderOnceSync(taking)) {
    return false;
  }
  try {
    if (holderOf(path)?.token !== input.dead.token) {
      return makeLock(path, input.me);
    }
    removeFolderSync(path);
    return makeLock(path, input.me);
  } finally {
    removeFolderSync(taking);
  }
}

/** Takes the check's lock for `me`, or says which run holds it. */
function takeLock(
  root: string,
  input: { readonly harness: string; readonly me: LockHolder },
): string | undefined {
  const path = lockFileOf(root, input.harness);
  if (makeLock(path, input.me)) {
    return undefined;
  }
  const held = holderOf(path);
  const busy = `a check of ${input.harness} is already running`;
  if (held !== undefined && isRunning(held.pid)) {
    return `${busy} (pid ${String(held.pid)})`;
  }
  if (held === undefined || !takeOver(path, { me: input.me, dead: held })) {
    return `${busy}, or another run is taking over a lock its holder left`;
  }
  return undefined;
}

/** Gives the lock back, only when `me` still holds it. */
function releaseLock(root: string, input: { readonly harness: string; readonly me: LockHolder }): void {
  const path = lockFileOf(root, input.harness);
  if (holderOf(path)?.token === input.me.token) {
    removeFolderSync(path);
  }
}

export type { LockHolder };
export { releaseLock, takeLock };
