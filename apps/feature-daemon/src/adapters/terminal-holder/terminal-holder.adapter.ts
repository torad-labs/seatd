import { HOLDER_ROOT_FILE } from "@seatd/holder-protocol/holder-protocol";
import { pathInRoot } from "@seatd/protocol/root-folder";
import type {
  HolderConnection,
  HolderEvents,
  HolderRefusal,
  TerminalHolder,
} from "#features/seats/terminal-holder.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { ChildLaunch } from "#kernel/child-launch.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { openSession } from "./holder-session.ts";

/*
 * The terminal holder beside `holder.sock` in seatd's root (20-terminal-holder.md section 3). Each connect
 * reads `holder.token`, says hello with it, and answers once the holder has handed over what it holds.
 *
 * A daemon no service manager runs, finding no holder answering, starts one in a session of its own (a detached
 * spawn, which Bun makes a session leader), so the holder outlives the daemon. A daemon a manager runs never
 * does, since the holder would join the daemon's containment and end with it: the first connect waits up to the
 * start deadline for the manager's holder, and fails saying that service is not running.
 */

/** How long the first connect waits for a holder to answer, one this daemon started or the manager's. */
const START_DEADLINE_MS = 10_000;
/** How often the first connect asks again while it waits. */
const START_POLL_MS = 100;

interface AdapterState {
  hasConnected: boolean;
  /** When this daemon last started a holder, by the monotonic clock, so a retry starts no second one. */
  startedHolderAt: number | undefined;
}

interface HolderPlace {
  readonly socketPath: string;
  readonly tokenPath: string;
  readonly options: TerminalHolderAdapterOptions;
}

type Connected = Result<HolderConnection, HolderRefusal>;

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function readToken(tokenPath: string): Promise<Result<string, string>> {
  try {
    const token = await Bun.file(tokenPath).text();
    if (token.length === 0) {
      return err(`${tokenPath} is empty`);
    }
    return ok(token);
  } catch (error) {
    return err(`${tokenPath} does not read: ${messageOf(error)}`);
  }
}

async function connectOnce(
  place: HolderPlace,
  attempt: { readonly events: HolderEvents; readonly deadline: number },
): Promise<Connected> {
  const token = await readToken(place.tokenPath);
  if (!token.ok) {
    return err({ kind: "unreachable", reason: token.error });
  }
  return openSession({
    socketPath: place.socketPath,
    token: token.value,
    events: attempt.events,
    logger: place.options.logger,
    clock: place.options.clock,
    deadline: attempt.deadline,
  });
}

/** Starts a holder in a session of its own, unless this daemon started one within the start deadline. */
function startHolder(place: HolderPlace, state: AdapterState): void {
  const { logger, launch } = place.options;
  const now = place.options.clock.monotonicMs();
  if (state.startedHolderAt !== undefined && now - state.startedHolderAt < START_DEADLINE_MS) {
    return;
  }
  const { command } = launch;
  try {
    const child = Bun.spawn([...command], {
      cwd: "/",
      env: { ...launch.env },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    child.unref();
    state.startedHolderAt = now;
    logger.info("no terminal holder answered, so this daemon started one", { command, pid: child.pid });
  } catch (error) {
    logger.error("the terminal holder could not be started", { command, error: messageOf(error) });
  }
}

/** Asks until a holder answers or `deadline` passes. The holder's own refusal ends the wait. */
async function waitForHolder(
  place: HolderPlace,
  attempt: { readonly events: HolderEvents; readonly deadline: number },
): Promise<Connected> {
  const last = await connectOnce(place, attempt);
  const remaining = attempt.deadline - place.options.clock.monotonicMs();
  if (last.ok || last.error.kind !== "unreachable" || remaining <= 0) {
    return last;
  }
  await new Promise<void>((resolve) => {
    place.options.clock.setTimer(Math.min(START_POLL_MS, remaining), resolve);
  });
  return waitForHolder(place, attempt);
}

/** The first connect, at the daemon's start: it waits for a holder, and under no manager starts one. */
async function connectAtStart(
  place: HolderPlace,
  state: AdapterState,
  events: HolderEvents,
): Promise<Connected> {
  const deadline = place.options.clock.monotonicMs() + START_DEADLINE_MS;
  const first = await connectOnce(place, { events, deadline });
  if (first.ok || first.error.kind === "refused") {
    return first;
  }
  const hasTime = place.options.clock.monotonicMs() < deadline;
  if (hasTime && !place.options.isManaged) {
    startHolder(place, state);
  }
  let waited: Connected = first;
  if (hasTime) {
    waited = await waitForHolder(place, { events, deadline });
  }
  if (waited.ok || waited.error.kind === "refused" || !place.options.isManaged) {
    return waited;
  }
  return err({
    kind: "unreachable",
    reason: `${place.options.holderMissing}: nothing answered at ${place.socketPath} within ${START_DEADLINE_MS} ms (${waited.error.reason})`,
  });
}

/** A reconnect asks once. Under no manager, one that finds no holder starts one for the next try. */
async function reconnect(place: HolderPlace, state: AdapterState, events: HolderEvents): Promise<Connected> {
  const deadline = place.options.clock.monotonicMs() + START_DEADLINE_MS;
  const answer = await connectOnce(place, { events, deadline });
  if (!answer.ok && answer.error.kind === "unreachable" && !place.options.isManaged) {
    startHolder(place, state);
  }
  return answer;
}

export interface TerminalHolderAdapterOptions {
  /** seatd's root, where `holder.sock` and `holder.token` are. */
  readonly rootDir: AbsolutePath;
  /** Whether a service manager runs this daemon, which then never starts a holder. */
  readonly isManaged: boolean;
  /**
   * The words a managed daemon that finds no holder begins its failure with, naming the manager's holder job as the
   * platform does: `seatd-holder.service is not running`, or launchd's label `is not loaded` with the line that loads it.
   */
  readonly holderMissing: string;
  /** How this daemon starts a holder, when it starts one: the holder's command and environment. */
  readonly launch: ChildLaunch;
  readonly logger: Logger;
  readonly clock: Clock;
}

export function createTerminalHolderAdapter(options: TerminalHolderAdapterOptions): TerminalHolder {
  const place: HolderPlace = {
    socketPath: pathInRoot(options.rootDir, HOLDER_ROOT_FILE.socket),
    tokenPath: pathInRoot(options.rootDir, HOLDER_ROOT_FILE.token),
    options,
  };
  const state: AdapterState = { hasConnected: false, startedHolderAt: undefined };
  return {
    connect: (events: HolderEvents): Promise<Connected> => {
      if (state.hasConnected) {
        return reconnect(place, state, events);
      }
      state.hasConnected = true;
      return connectAtStart(place, state, events);
    },
  };
}
