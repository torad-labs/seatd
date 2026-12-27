import {
  folderNamesSync,
  putFileOnceSync,
  readTextSync,
  removeFolderSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { hostSignals } from "../composition/platform.ts";

/*
 * One run of a check at a time per root. The lock is a file put in place only if none is there, already holding its
 * holder's pid and a token of its own, so no lock is ever seen without its holder. A lock whose holder died is taken
 * over by exactly one run: a taker first puts a marker named for that lock's token, which only one can put, and only
 * then removes the dead lock and puts its own. A marker is a lock on the takeover, so a marker whose taker died part
 * way is taken over the same way, and no run is refused for good by a run that is gone. A token is never reused, so a
 * slow taker of an old lock finds the lock changed and refuses. A lock that holds no holder (one an older build was
 * writing when it died) is taken over as one whose holder died. Each temporary a lock or marker is written in is
 * named for its writer's pid (`<path>.<pid>.<token>.<uuid>.tmp`, or `<path>.<pid>.<token>.draft` from a build before
 * it), so one left by a writer that died before linking it is removed by the next run.
 */

interface LockHolder {
  readonly pid: number;
  readonly token: string;
}

/** The token a lock that holds no holder is taken over by. */
const NO_HOLDER = "no-holder";
/** The end of a draft an earlier build wrote a lock in. */
const DRAFT_SUFFIX = ".draft";
/** The end of the temporary the one whole-file write makes a lock in: a random UUID, then `.tmp`. */
const TEMPORARY_END = /\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/u;

/** The lock's place for one check under the root. */
function lockFileOf(root: string, harness: string): string {
  return `${root}/agent-checks/${harness}.lock`;
}

/** Who holds the lock at `path`: undefined when there is none, and no live pid when it names none. */
function holderOf(path: string): LockHolder | undefined {
  const text = readTextSync(path);
  if (text === undefined) {
    return undefined;
  }
  const [pid, token] = text.trim().split(" ");
  const holder = Number(pid);
  if (!(Number.isSafeInteger(holder) && holder > 0)) {
    return { pid: 0, token: NO_HOLDER };
  }
  return { pid: holder, token: token ?? String(holder) };
}

/**
 * Whether the holder named by `pid` may still run. The lock names its holder by pid alone, so the host says it is gone
 * when it has no process of the number, and never that it is alive. Anything but gone, alive or not known, keeps the
 * lock: a lock is taken over, and a draft removed, only when its writer is gone.
 */
function isRunning(pid: number): boolean {
  if (pid <= 0) {
    return false;
  }
  return hostSignals().presenceOf({ pid }) !== "gone";
}

/** Writes under a temporary named for `me`'s pid, so a later run can tell whether its writer still runs. */
function putLock(path: string, me: LockHolder): boolean {
  return putFileOnceSync(path, {
    text: `${String(me.pid)} ${me.token}`,
    writer: `${String(me.pid)}.${me.token}`,
  });
}

/** `name` less its temporary's or draft's end, `<path>.<pid>.<token>`; undefined when it is neither. */
function writerNameOf(name: string): string | undefined {
  if (name.endsWith(DRAFT_SUFFIX)) {
    return name.slice(0, -DRAFT_SUFFIX.length);
  }
  const end = TEMPORARY_END.exec(name);
  if (end === null) {
    return undefined;
  }
  return name.slice(0, end.index);
}

/** The pid a temporary or draft of the lock at `path` is named for, or undefined when `name` is neither. */
function draftPidOf(path: string, name: string): number | undefined {
  const lockName = path.slice(path.lastIndexOf("/") + 1);
  const writer = writerNameOf(name);
  if (!(name.startsWith(`${lockName}.`) && writer !== undefined)) {
    return undefined;
  }
  const pid = Number(writer.split(".").at(-2));
  if (!(Number.isSafeInteger(pid) && pid > 0)) {
    return undefined;
  }
  return pid;
}

/** Removes the drafts of the lock at `path`, and of its markers, whose writer died before linking them in place. */
function removeDeadDrafts(path: string): void {
  const folder = path.slice(0, path.lastIndexOf("/"));
  for (const name of folderNamesSync(folder) ?? []) {
    const pid = draftPidOf(path, name);
    if (pid !== undefined && !isRunning(pid)) {
      removeFolderSync(`${folder}/${name}`);
    }
  }
}

/**
 * Puts `me`'s lock at `path`: at once when none is there, or by taking over one whose holder died. False when a live
 * holder has it, or another run is taking it over.
 */
function claim(path: string, me: LockHolder): boolean {
  if (putLock(path, me)) {
    return true;
  }
  const held = holderOf(path);
  if (held === undefined) {
    return putLock(path, me);
  }
  if (isRunning(held.pid)) {
    return false;
  }
  const marker = `${path}.taking-${held.token}`;
  if (!claim(marker, me)) {
    return false;
  }
  try {
    if (holderOf(path)?.token === held.token) {
      removeFolderSync(path);
    }
    return putLock(path, me);
  } finally {
    removeFolderSync(marker);
  }
}

/** Takes the check's lock for `me`, or says which run holds it. */
function takeLock(
  root: string,
  input: { readonly harness: string; readonly me: LockHolder },
): string | undefined {
  const path = lockFileOf(root, input.harness);
  removeDeadDrafts(path);
  if (claim(path, input.me)) {
    return undefined;
  }
  const busy = `a check of ${input.harness} is already running`;
  const held = holderOf(path);
  if (held !== undefined && isRunning(held.pid)) {
    return `${busy} (pid ${String(held.pid)})`;
  }
  return `${busy}, or another run is taking over a lock its holder left`;
}

/** Gives the lock back, only when `me` still holds it. */
function releaseLock(root: string, input: { readonly harness: string; readonly me: LockHolder }): void {
  const path = lockFileOf(root, input.harness);
  if (holderOf(path)?.token === input.me.token) {
    removeFolderSync(path);
  }
}

function checkOwner(root: string, harness: string): string | undefined {
  return holderOf(lockFileOf(root, harness))?.token;
}

export type { LockHolder };
export { checkOwner, isRunning, releaseLock, takeLock };
