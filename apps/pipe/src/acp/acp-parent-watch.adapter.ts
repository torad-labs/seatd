import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import type { JsonRecord } from "./acp.types.ts";
import { type LauncherIdentity, launcherLifeOf } from "./acp-launcher-identity.policy.ts";

/*
 * Notices that the launcher that started a `seatd-pipe --agy` translator is gone (`acp-process.adapter.ts`). A
 * translator behind the launcher has nobody to write to once the launcher dies: Desktop reads the launcher, not the
 * translator. Its input ending is not that news, since input also ends when a session is simply over and its turns
 * are left to finish.
 *
 * A launcher says which process it is (`acp-launcher-identity.policy.ts`), and the host is read for that very life of
 * its pid: at once, before the translator waits on anything, and then as long as it runs. The launcher is gone only
 * when the host says so: there is no such process, or the pid is another life's. A read the host did not answer says
 * neither that the launcher lives nor that it died. It is unknown, it ends nothing, and the launcher is read again:
 * a launcher that still runs must not lose its session, and every `agy` under it, to one read that failed. That is
 * said once each time the host stops answering. A launcher that did die is seen gone by the first read that answers.
 * All of it holds where a wrapper stands between the two, whose own pid never changes and says nothing of the
 * launcher behind it, and for a launcher that died before the translator read anything at all.
 *
 * Only where the launcher said nothing of itself, as one of an earlier build does, is it known by the pid the system
 * gives for the translator's parent. When a process's parent dies the system gives the process another parent, so
 * the pid read later differs from the one read at start. It is compared with that first read and never with 1: on a
 * machine with a subreaper the new parent is the subreaper, whose pid is not 1. Bun reads the parent's pid from the
 * system each time it is asked (checked on Linux and macOS with Bun 1.4.5). The parent's pid is never asked of a
 * launcher that named itself: behind a wrapper it would answer for the wrapper, and hide the launcher's death.
 */

/** How often the launcher is read. */
const PARENT_POLL_MS = 500;

interface ParentWatchOptions {
  readonly pollMs?: number;
  ppid?(): number;
  /** The launcher as it said it is; none when it said nothing, which is then known by the parent's pid. */
  readonly launcher?: LauncherIdentity | undefined;
  /** One read of the host for a pid; none where the host has no reads, which answers for no launcher. */
  identity?(pid: number): Read<ProcessIdentity>;
  /** Where a host that stops answering for the launcher is said, once each time it stops. */
  log?(line: string): void;
}

/** What a host with no reads answers for any pid. */
const NO_READS: Read<ProcessIdentity> = { kind: "unreadable", reason: "no process reads on this host" };

interface ParentWatch {
  /** Calls `seen` once, in the very turn the launcher is read gone: at once when it already is. */
  onGone(seen: () => void): void;
  stop(): void;
}

function watchParent(options: ParentWatchOptions = {}): ParentWatch {
  const read = options.ppid ?? ((): number => process.ppid);
  const atStart = read();
  const { launcher, identity } = options;
  let isUnread = false;
  const isGoneNow = (): boolean => {
    if (launcher === undefined) {
      return read() !== atStart;
    }
    const answer = identity?.(launcher.pid) ?? NO_READS;
    const life = launcherLifeOf(launcher, answer);
    if (life === "unread" && !isUnread && answer.kind === "unreadable") {
      options.log?.(
        `seatd-pipe: the launcher could not be read (${answer.reason}); it is not taken for gone, and is read again`,
      );
    }
    isUnread = life === "unread";
    // Gone is the one answer that ends the session: a read that was not answered says nothing of the launcher.
    return life === "gone";
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = (): void => clearInterval(timer);
  return {
    onGone: (seen: () => void): void => {
      if (isGoneNow()) {
        seen();
        return;
      }
      timer = setInterval((): void => {
        if (isGoneNow()) {
          stop();
          seen();
        }
      }, options.pollMs ?? PARENT_POLL_MS);
      // Unref'd, so a translator whose session is over is never kept for it.
      timer.unref();
    },
    stop,
  };
}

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
  /** Ends every `agy` this process started, at once, and lets none be started after (`acp-agy-children.adapter.ts`). */
  endChildren(): void;
  log(line: string): void;
  readonly parent?: ParentWatch;
  readonly launcher?: LauncherIdentity | undefined;
  identity?(pid: number): Read<ProcessIdentity>;
}

/**
 * A translator behind the launcher watches for the launcher's death. Nobody is left to read what its session would
 * still write, so in the turn the death is seen every `agy` it started is ended, before anything that could wait:
 * then the whole end is given the bound a signal sets, past which the process ends at once, and the session is
 * closed. The first read is made here, before the caller waits on anything.
 */
function launcherWatchOf(options: LauncherWatchOptions): LauncherWatch {
  const { boundMs } = options;
  if (boundMs === undefined) {
    return { closing: new Promise<void>((): void => undefined), isGone: (): boolean => false };
  }
  let isGone = false;
  const closing = Promise.withResolvers<void>();
  const parent = options.parent ?? watchParent(options);
  parent.onGone((): void => {
    isGone = true;
    options.endChildren();
    options.log("seatd-pipe: the launcher is gone; closing the session");
    options.endWithin(boundMs);
    closing.resolve();
  });
  return { closing: closing.promise, isGone: (): boolean => isGone };
}

/**
 * The session's edges behind a launcher watch: whether the launcher is gone, and nothing written to it once it is.
 * Nobody reads what a reply would say then, late or not, and a write to a pipe nobody holds can only fail or wait.
 */
function edgesBehind<Deps extends { writeLine(line: JsonRecord): void }>(
  deps: Deps,
  launcher: Pick<LauncherWatch, "isGone">,
): Deps & { isLauncherGone(): boolean } {
  return {
    ...deps,
    isLauncherGone: launcher.isGone,
    writeLine: (line: JsonRecord): void => {
      if (!launcher.isGone()) {
        deps.writeLine(line);
      }
    },
  };
}

export type { LauncherWatch, ParentWatch };
export { edgesBehind, launcherWatchOf, watchParent };
