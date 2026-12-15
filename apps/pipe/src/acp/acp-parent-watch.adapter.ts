/*
 * Notices that the process that started a `seatd-pipe --acp` translator is gone (`acp-process.adapter.ts`). A
 * translator behind the launcher has nobody to write to once the launcher dies: Desktop reads the launcher, not the
 * translator. Its input ending is not that news, since input also ends when a session is simply over and its turns
 * are left to finish.
 *
 * The parent is known by the pid the system gives for it. When a process's parent dies the system gives the process
 * another parent, so the pid read later differs from the one read at start. It is compared with that first read and
 * never with 1: on a machine with a subreaper the new parent is the subreaper, whose pid is not 1. Bun reads the
 * parent's pid from the system each time it is asked (checked on Linux and macOS with Bun 1.4.5).
 */

/** How often the parent's pid is read. */
const PARENT_POLL_MS = 500;

interface ParentWatch {
  /** Settles once the parent read differs from the one read at start. */
  readonly gone: Promise<void>;
  stop(): void;
}

function watchParent(options: { readonly pollMs?: number; ppid?(): number } = {}): ParentWatch {
  const read = options.ppid ?? ((): number => process.ppid);
  const atStart = read();
  const gone = Promise.withResolvers<void>();
  const timer = setInterval((): void => {
    if (read() !== atStart) {
      clearInterval(timer);
      gone.resolve();
    }
  }, options.pollMs ?? PARENT_POLL_MS);
  // Unref'd, so a translator whose session is over is never kept for it.
  timer.unref();
  return { gone: gone.promise, stop: (): void => clearInterval(timer) };
}

/** How long a session whose launcher is gone is left to finish what it was doing before it is closed. */
const LAUNCHER_GONE_DRAIN_MS = 1000;

/** What a translator does about its launcher's death: when its session must close, and whether that is why. */
interface LauncherWatch {
  /** Settles when the session must close because the launcher is gone; never, for a translator with no launcher. */
  readonly closing: Promise<void>;
  isGone(): boolean;
}

interface LauncherWatchOptions {
  /** The bound a signal sets on shutdown; none for a translator no launcher started, which watches nothing. */
  readonly boundMs: number | undefined;
  /** Ends the process at once past a bound (`AcpShutdownSignals.endWithin`). */
  endWithin(ms: number): void;
  log(line: string): void;
  readonly drainMs?: number;
  readonly parent?: ParentWatch;
}

/**
 * A translator behind the launcher watches for the launcher's death. Its input ending does not close a session that
 * holds a turn, and nobody is left to read that turn. So from the launcher's death the session is left a bounded time
 * to finish, then closed; and the whole end has the bound a signal sets, past which the process ends at once.
 */
function launcherWatchOf(options: LauncherWatchOptions): LauncherWatch {
  const { boundMs } = options;
  if (boundMs === undefined) {
    return { closing: new Promise<void>((): void => undefined), isGone: (): boolean => false };
  }
  let isGone = false;
  const parent = options.parent ?? watchParent();
  const closing = parent.gone.then(async (): Promise<void> => {
    isGone = true;
    options.log("seatd-pipe: the launcher is gone; closing the session");
    options.endWithin(boundMs);
    await Bun.sleep(options.drainMs ?? LAUNCHER_GONE_DRAIN_MS);
  });
  return { closing, isGone: (): boolean => isGone };
}

export type { LauncherWatch, ParentWatch };
export { launcherWatchOf, watchParent };
