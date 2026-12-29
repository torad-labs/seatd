import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatRenaming } from "./seat-renaming.port.ts";
import type { SeatSessionNames } from "./seat-session-names.port.ts";

/*
 * Session to seat (docs/architecture.md section 4). seatd watches the person's name of each running seat's session;
 * when it changes to a name that is not the seat's, the seat is renamed by the standard to
 * `<project>-<worktree>-<that name>`. That rename is not written back to the session, so the person's own wording
 * stays as they wrote it and nothing loops. The same watch names a Codex session after its seat once seatd has
 * found it, since Codex's launch takes no name (section 3).
 */

/** How often the sessions' names are read: a rename shows within this, and an idle fleet reads only file sizes. */
const DEFAULT_WATCH_INTERVAL_MS = 2000;

interface WatchState {
  readonly deps: SessionNamesDeps;
  /**
   * The person's name each seat's session was last seen with, by the name the seat's process was launched under, so a
   * name is acted on once, when it changes.
   */
  readonly lastSeen: Map<SeatName, string>;
  timer: TimerId | undefined;
  isStopped: boolean;
  isTicking: boolean;
}

async function followSession(state: WatchState, seat: SeatName): Promise<void> {
  const { sessions, renaming, logger } = state.deps;
  sessions.nameNewSession(seat);
  const read = sessions.personNameOf(seat);
  if (read === undefined) {
    return;
  }
  const { person } = read;
  if (person === undefined) {
    // The session's newest name is no person's now, so a name the person gives it next is a change, the last one too.
    state.lastSeen.delete(seat);
    return;
  }
  if (state.lastSeen.get(seat) === person) {
    return;
  }
  const target = await sessions.seatNameFor(seat, person);
  if (target === undefined) {
    state.lastSeen.set(seat, person);
    logger.warn("a session's name makes no seat name; the seat keeps its own", { seat, session: person });
    return;
  }
  const renamed = await renaming.rename(seat, { to: target, cause: "session" });
  if (!renamed.ok) {
    logger.warn("a seat was not renamed after its session", { seat, to: target, reason: renamed.error.kind });
    return;
  }
  state.lastSeen.set(seat, person);
  if (renamed.value.from !== renamed.value.to) {
    logger.info("a seat took the name a person gave its session", {
      seat,
      from: renamed.value.from,
      to: target,
    });
  }
}

async function followSafely(state: WatchState, seat: SeatName): Promise<void> {
  try {
    await followSession(state, seat);
  } catch (followError) {
    state.deps.logger.warn("a seat's session name could not be followed", { seat, error: followError });
  }
}

/** One read of every running seat's session name, one seat at a time; a seat that fails is logged and skipped. */
async function tick(state: WatchState): Promise<void> {
  if (state.isTicking) {
    return;
  }
  state.isTicking = true;
  try {
    const seats = state.deps.sessions.seats();
    const running = new Set(seats);
    for (const seat of [...state.lastSeen.keys()]) {
      if (!running.has(seat)) {
        state.lastSeen.delete(seat);
      }
    }
    // One seat at a time, so two seats renamed after one session name never race for it.
    await seats.reduce(
      (previous: Promise<void>, seat: SeatName) => previous.then(() => followSafely(state, seat)),
      Promise.resolve(),
    );
  } finally {
    state.isTicking = false;
  }
}

function schedule(state: WatchState): void {
  if (state.isStopped) {
    return;
  }
  const { clock, intervalMs } = state.deps;
  state.timer = clock.setTimer(intervalMs ?? DEFAULT_WATCH_INTERVAL_MS, () => {
    state.timer = undefined;
    void tick(state).then(
      () => {
        schedule(state);
      },
      (error: unknown) => {
        state.deps.logger.warn("session name watch tick failed", { error });
        schedule(state);
      },
    );
  });
}

export interface SessionNamesDeps {
  readonly sessions: SeatSessionNames;
  readonly renaming: SeatRenaming;
  readonly clock: Clock;
  readonly logger: Logger;
  /** How often the names are read; 2 s by default. */
  readonly intervalMs?: number | undefined;
}

export interface SessionNamesWatch extends Disposable {
  /** Reads every running seat's session name once, now. */
  check(): Promise<void>;
}

/** Follows each running seat's session name until disposed. */
export function watchSessionNames(deps: SessionNamesDeps): SessionNamesWatch {
  const state: WatchState = {
    deps,
    lastSeen: new Map(),
    timer: undefined,
    isStopped: false,
    isTicking: false,
  };
  schedule(state);
  return {
    check: (): Promise<void> => tick(state),
    [Symbol.dispose]: (): void => {
      state.isStopped = true;
      if (state.timer !== undefined) {
        deps.clock.clearTimer(state.timer);
        state.timer = undefined;
      }
    },
  };
}
