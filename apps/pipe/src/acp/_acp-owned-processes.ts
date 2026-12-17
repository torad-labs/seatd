/*
 * What a real-process test started and must end. Bun ends a test that outlasts its timeout by moving on: the body is
 * left suspended and its `finally` never runs. The runner's own scope does run, after every test of the file has
 * finished or timed out, so a test file calls `endOwned` there (`afterAll`). A test registers each process, group and
 * folder it starts here, ends them promptly itself in its `finally`, and the scope ends what a timed-out test left:
 * only what was registered, never a pid found or guessed. A child is registered in the statement that starts it, a
 * folder in the one that makes it, so no timeout falls between a thing existing and the test owning it.
 *
 * A file that forgets that line is held all the same. What is registered is tagged with the test file running (`Bun.main`,
 * which Bun sets to the file it is running, one after another, in the one process `--no-isolate` shares), and once
 * another file runs, what the earlier one left is ended (`sweepStale`): a wait stops, a process is killed, a folder
 * removed. Bun offers no event for that (a hook cannot be registered from inside a concurrent test, a module is evaluated
 * once for every file, and a test is handed no context), so the registry looks at which file runs while it holds anything.
 *
 * What a test leaves in the last file, or in any file, when the process ends is ended by the keeper (`_acp-owned-keeper.ts`),
 * which this module starts beside the process, since `bun test` ends without an exit event to hang that on. Children,
 * groups and folders are held there until they end; what is meant to outlive a file, as a build shared by files, is held
 * there alone (`ownFolderForProcess`), so only the process's end removes it.
 */

const POLL_MS = 20;
const KEEPER = Bun.fileURLToPath(new URL("./_acp-owned-keeper.ts", import.meta.url));
/** How often the registry looks at which file runs, while it holds anything. */
const SWEEP_MS = 20;
type End = () => void;

interface Killer {
  kill(pid: number, signal: string | number): void;
}

/** A child a test started, ended if it is still running then. */
interface OwnedChild {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: number | NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): void;
}

/** What the keeper ends when the process does: a child, a group or a folder, as `_acp-owned-keeper.ts` reads it. */
interface Held {
  readonly kind: "child" | "group" | "folder";
  readonly target: string;
  readonly mark?: string;
}

/**
 * The keeper, started here, when the module is first evaluated and no test is running: Bun ends a process a test
 * started when that test ends, and the keeper must outlive them all.
 */
function startKeeper(): Bun.Subprocess<"pipe", "ignore", "ignore"> | undefined {
  try {
    const keeper = Bun.spawn({
      cmd: [Bun.argv[0] ?? "bun", KEEPER],
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    keeper.unref();
    return keeper;
  } catch (error: unknown) {
    reportError(error);
    return undefined;
  }
}

const keeper = startKeeper();
/** What the keeper is to end, each with how to tell that it already ended by itself. */
const heldAtExit = new Map<Held, () => boolean>();

function tellKeeper(): void {
  try {
    const held = [...heldAtExit].filter(([, isOver]) => !isOver()).map(([entry]) => entry);
    keeper?.stdin.write(`${JSON.stringify(held)}\n`);
    keeper?.stdin.flush();
  } catch (error: unknown) {
    reportError(error);
  }
}

/**
 * Has the keeper end this when the process does, unless the returned release is called first, or `isOver` says it
 * ended by itself by the time what is held changes next (a child that exited is not held: its number is the system's to
 * give to another, and is never signalled).
 */
function holdAtExit(held: Held, isOver: () => boolean = (): boolean => false): End {
  const entry = { ...held };
  heldAtExit.set(entry, isOver);
  tellKeeper();
  return (): void => {
    if (heldAtExit.delete(entry)) {
      tellKeeper();
    }
  };
}

/** What is registered and not yet ended, in the order it was registered. */
const owned = new Set<End>();
/** The test file that was running when each was registered. */
const fileOf = new Map<End, string>();
let sweeper: ReturnType<typeof setInterval> | undefined;

/** The test file running now. */
function runningFile(): string {
  return Bun.main;
}

/** Registers how to end something; the end it returns runs `end` once and forgets it. */
function own(end: End): End {
  let isEnded = false;
  const once = (): void => {
    if (isEnded) {
      return;
    }
    isEnded = true;
    owned.delete(once);
    fileOf.delete(once);
    end();
  };
  owned.add(once);
  fileOf.set(once, runningFile());
  startSweeping();
  return once;
}

/** Runs every end, last registered first, and says the first failure once all have run. */
function endEach(ends: readonly End[]): void {
  const failures: unknown[] = [];
  for (const end of ends.toReversed()) {
    try {
      end();
    } catch (error: unknown) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
}

/** The runner's scope for the file (`afterAll`): ends what a test that never reached its `finally` left. */
function endOwned(): void {
  endEach([...owned]);
}

/** Ends what an earlier file registered and did not end, once another file runs. */
function sweepStale(): void {
  const stale = [...owned].filter((end) => fileOf.get(end) !== runningFile());
  try {
    endEach(stale);
  } catch (error: unknown) {
    reportError(error);
  }
  if (owned.size === 0 && sweeper !== undefined) {
    clearInterval(sweeper);
    sweeper = undefined;
  }
}

function startSweeping(): void {
  if (sweeper === undefined) {
    sweeper = setInterval(sweepStale, SWEEP_MS);
    sweeper.unref();
  }
}

/**
 * Registers `child` to be ended if it is still running when its end runs, or when the process does (the keeper kills
 * it).
 */
function ownChild(child: OwnedChild): End {
  const release = holdAtExit({ kind: "child", target: String(child.pid) });
  return own(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    release();
  });
}

/** Makes a folder (mode 700, a name no one else has), failing when it exists: it is someone else's. */
function makeFolder(root: string): void {
  const made = Bun.spawnSync(["/bin/mkdir", "-m", "700", root], { stdout: "ignore", stderr: "pipe" });
  if (made.exitCode !== 0) {
    throw new Error(`could not make ${root}: ${made.stderr.toString().trim()}`);
  }
}

/**
 * Makes a folder of the test's own and registers it to be removed once everything registered after it has ended, or
 * when the process ends (the keeper removes it). The make is exclusive and the registration follows it with no
 * suspension between: a folder that already exists is someone else's, so the make fails, nothing is registered and
 * nothing is removed.
 */
function ownFolder(root: string): End {
  makeFolder(root);
  const release = holdAtExit({ kind: "folder", target: root });
  return own(() => {
    Bun.spawnSync(["rm", "-rf", root]);
    release();
  });
}

/**
 * Makes a folder that outlives the file that made it, as a build the files of a worker share: no file's end and no
 * later file's start removes it, only the end of the process (the keeper removes it), or the returned end.
 */
function ownFolderForProcess(root: string): End {
  makeFolder(root);
  const release = holdAtExit({ kind: "folder", target: root });
  return (): void => {
    Bun.spawnSync(["rm", "-rf", root]);
    release();
  };
}

/**
 * Waits for what a test's own process was started to do. It ends when the thing it waits on is over (`isOver`: its
 * process ended, its folder closed) with what it never saw, or when the runner stops waiting for the test, which it
 * sees by another test file running. There is no count of polls or milliseconds in it: how long a process takes on a
 * loaded machine is not what a test measures.
 */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  isOver: () => boolean | Promise<boolean>,
): Promise<void> {
  const file = runningFile();
  for (;;) {
    if (runningFile() !== file) {
      throw new Error(`the test ended while it waited for ${what} (started in ${file})`);
    }
    const wasOver = await isOver();
    if (await predicate()) {
      return;
    }
    if (wasOver) {
      throw new Error(`never saw ${what}`);
    }
    await Bun.sleep(POLL_MS);
  }
}

export type { End, Killer };
export { endEach, endOwned, holdAtExit, own, ownChild, ownFolder, ownFolderForProcess, runningFile, waitFor };
