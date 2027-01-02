import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import type { AgyConnection } from "./acp.types.ts";
import { createAgyChildren } from "./acp-agy-children.adapter.ts";
import type { LauncherIdentity } from "./acp-launcher-identity.policy.ts";
import { type LauncherWatch, launcherWatchOf, watchParent } from "./acp-parent-watch.adapter.ts";
import { readLauncherIdentity } from "./acp-process-witnesses.adapter.ts";

/*
 * A session's watch of its launcher on the stage of the ownership oracle (`_acp-ownership-stage.ts`), set up as a
 * translator's process sets its own up: the real watch, reading the host for the launcher's very life as long as the
 * session runs, and the real hold on every `agy` the session started, which the watch ends when it reads the launcher
 * gone. The one edge is the host's answer: the stage's launcher is a real process that never changes, and a test
 * says what the host answers for it, for one read or from then on.
 */

/** What the host is made to answer for the launcher. */
interface LauncherHost {
  readonly launcher: LauncherIdentity;
  /** How many of the next reads the host does not answer. */
  unanswered: number;
  /** Whether the host answers for another process in the launcher's place: its pid, started at another time. */
  isReplaced: boolean;
  /** How many reads the host was asked for. */
  reads: number;
}

/** How often a watched launcher is read. No wait of the stage counts them. */
const POLL_MS = 2;
/** The bound a signal sets on the end of a translator's process; the stage's process is the test's, and is not ended. */
const BOUND_MS = 1;

function readsOf(host: LauncherHost): (pid: number) => Read<ProcessIdentity> {
  return (pid: number): Read<ProcessIdentity> => {
    host.reads += 1;
    if (host.unanswered > 0) {
      host.unanswered -= 1;
      return { kind: "unreadable", reason: "the host did not answer" };
    }
    const read = readLauncherIdentity(pid);
    if (!host.isReplaced || read.kind !== "known") {
      return read;
    }
    const start = parseProcessStart(`${read.value.start}1`);
    if (start === undefined) {
      return { kind: "absent" };
    }
    return { kind: "known", value: { ...read.value, start } };
  };
}

/** A session's watch of its launcher, and the agents the session started that the watch ends. */
interface Watched {
  readonly watch: LauncherWatch;
  /** Whether an agent may still be started: not once the watch ended them. */
  mayStart(): boolean;
  /** Holds an agent the session started, by the handle its connection has on it. */
  own(connection: Pick<AgyConnection, "kill">): void;
  /** Stops reading the host, for a stage that is over. */
  stop(): void;
}

function watchedBy(host: LauncherHost, log: (line: string) => void): Watched {
  const children = createAgyChildren(log);
  const identity = readsOf(host);
  const parent = watchParent({ pollMs: POLL_MS, launcher: host.launcher, identity });
  const watch = launcherWatchOf({
    boundMs: BOUND_MS,
    endWithin: (): void => undefined,
    endChildren: (): void => children.endAll(),
    log,
    parent,
    identity,
  });
  // The stage sees no agent's exit but through its connection: each is held until the stage is over.
  const never = new Promise<void>((): void => undefined);
  return {
    watch,
    mayStart: (): boolean => children.mayStart(),
    own: (connection: Pick<AgyConnection, "kill">): void => {
      children.own({ exited: never, kill: (): void => connection.kill?.() });
    },
    stop: (): void => parent.stop(),
  };
}

export type { LauncherHost };
export { watchedBy };
