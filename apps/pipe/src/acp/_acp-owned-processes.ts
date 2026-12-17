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
 * What is not covered: after a timed-out test in the last file of a worker, what it owned lives until it ends by itself,
 * as before this registry. This Bun gives a test no event for the end of a file or of the process (`exit`, `beforeExit`,
 * `unload` and the signals do not fire in `bun test`), and a helper that signalled a process by a number it kept, once
 * the process may have ended and the number been given to another, would risk a stranger's process; so no one does.
 * What outlives a file on purpose, as a build the files of a worker share, is made by `makeSharedFolder` and is in
 * no one's registry.
 */

const POLL_MS = 20;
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

/** Registers `child` to be ended if it is still running when its end runs, through the handle Bun ties to the child. */
function ownChild(child: OwnedChild): End {
  return own(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });
}

/** Registers `child` as `ownChild` does and answers it, so that a spawn reads `const child = owning(Bun.spawn(...))`. */
function owning<T extends OwnedChild>(child: T): T {
  ownChild(child);
  return child;
}

/** Makes a folder (mode 700, a name no one else has), failing when it exists: it is someone else's. */
function makeFolder(root: string): void {
  const made = Bun.spawnSync(["/bin/mkdir", "-m", "700", root], { stdout: "ignore", stderr: "pipe" });
  if (made.exitCode !== 0) {
    throw new Error(`could not make ${root}: ${made.stderr.toString().trim()}`);
  }
}

/**
 * Makes a folder of the test's own and registers it to be removed once everything registered after it has ended. The make is exclusive and the registration follows it with no
 * suspension between: a folder that already exists is someone else's, so the make fails, nothing is registered and
 * nothing is removed.
 */
function ownFolder(root: string): End {
  makeFolder(root);
  return own(() => {
    Bun.spawnSync(["rm", "-rf", root]);
  });
}

/**
 * Makes a folder that outlives the file that made it, as a build the files of a worker share. No file's end and no
 * later file's start removes it, and nothing removes it when the process ends: the caller names it so that the next
 * run replaces it (`_acp-product-build.adapter.ts`).
 */
function makeSharedFolder(root: string): void {
  makeFolder(root);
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
export { endEach, endOwned, makeSharedFolder, own, ownChild, ownFolder, owning, runningFile, waitFor };
