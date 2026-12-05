/*
 * What a real-process test started and must end. Bun ends a test that outlasts its timeout by moving on: the body is
 * left suspended and its `finally` never runs. The runner's own scope does run, after every test of the file has
 * finished or timed out, so a test file calls `endOwned` there (`afterAll`). A test registers each process, group and
 * folder it starts here, ends them promptly itself in its `finally`, and the scope ends what a timed-out test left:
 * only what was registered, never a pid found or guessed. A child is registered in the statement that starts it, a
 * folder in the one that makes it, so no timeout falls between a thing existing and the test owning it.
 */

const POLL_MS = 20;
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

/** Registers how to end something; the end it returns runs `end` once and forgets it. */
function own(end: End): End {
  let isEnded = false;
  const once = (): void => {
    if (isEnded) {
      return;
    }
    isEnded = true;
    owned.delete(once);
    end();
  };
  owned.add(once);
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

/** Registers `child` to be ended if it is still running when its end runs. */
function ownChild(child: OwnedChild): End {
  return own(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });
}

/**
 * Makes a folder of the test's own (mode 700, a name no one else has) and registers it to be removed once everything
 * registered after it has ended. The make is exclusive and the registration follows it with no suspension between:
 * a folder that already exists is someone else's, so the make fails, nothing is registered and nothing is removed.
 */
function ownFolder(root: string): End {
  const made = Bun.spawnSync(["/bin/mkdir", "-m", "700", root], { stdout: "ignore", stderr: "pipe" });
  if (made.exitCode !== 0) {
    throw new Error(`could not make ${root}: ${made.stderr.toString().trim()}`);
  }
  return own(() => {
    Bun.spawnSync(["rm", "-rf", root]);
  });
}

/**
 * Waits for what a test's own process was started to do. It ends when the thing it waits on is over (`isOver`: its
 * process ended, its folder closed) with what it never saw, or when the runner stops waiting for the test. There is
 * no count of polls or milliseconds in it: how long a process takes on a loaded machine is not what a test measures.
 */
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  what: string,
  isOver: () => boolean | Promise<boolean>,
): Promise<void> {
  for (;;) {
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
export { endEach, endOwned, own, ownChild, ownFolder, waitFor };
