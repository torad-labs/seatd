import {
  isTracked,
  markGap,
  releaseUntracked,
  replayOffset,
  unclaimedOf,
} from "./held-terminal-claims.service.ts";
import {
  type Entry,
  endEveryProcess,
  endLost,
  finish,
  type Holding,
  type Link,
  receive,
} from "./held-terminal-entries.service.ts";
import { holderPidOf, holderProcessOf, holderReading, logKept } from "./holder-presence.service.ts";
import type { SeatExit } from "./seat.types.ts";
import type {
  HeldTerminal,
  HolderConnection,
  HolderDisconnect,
  HolderEvents,
} from "./terminal-holder.port.ts";

/*
 * The connection to the terminal holder (20-terminal-holder.md section 6.4): each link's events, and the
 * reconnects after a drop, which decide from what the holder still lists which processes lived through it.
 */

/** Replays pending resize and signals queued while the holder was transiently disconnected. */
function replayPendingControl(connection: HolderConnection, entry: Entry): void {
  if (entry.pendingResize !== undefined) {
    const resize = entry.pendingResize;
    entry.pendingResize = undefined;
    connection.resize(entry.id, resize);
  }
  for (const signal of entry.pendingSignals.splice(0)) {
    connection.signal(entry.id, signal);
  }
}

/** One terminal of the same holder: listed, it lived through the gap and its screen is rebuilt, and unlisted it ended. */
function resumeEntry(
  holding: Holding,
  entry: Entry,
  found: { readonly connection: HolderConnection; readonly terminal: HeldTerminal | undefined },
): void {
  const { connection, terminal } = found;
  if (terminal === undefined) {
    endLost(holding, entry);
    return;
  }
  if (entry.hasExited) {
    // It ended here already, past the window or by an exit heard before the drop: its seat lets the
    // terminal go, and the release reaches the holder now that it answers.
    return;
  }
  entry.offset = replayOffset(terminal);
  entry.waiting.length = 0;
  holding.state.listener?.rebuilt(entry.process, terminal.replay);
  if (terminal.exit !== undefined) {
    finish(entry, terminal.exit);
    return;
  }
  replayPendingControl(connection, entry);
}

/** The same holder, reached again: what it still lists lived through the gap, and the rest ended. */
function resumeSameHolder(holding: Holding, connection: HolderConnection): void {
  const listed = new Map(connection.held.map((terminal) => [terminal.id, terminal]));
  for (const entry of [...holding.state.entries.values()]) {
    resumeEntry(holding, entry, { connection, terminal: listed.get(entry.id) });
  }
  for (const id of holding.state.released) {
    if (listed.has(id)) {
      connection.release(id);
    }
  }
  const { state } = holding;
  // Only this connection's list says which terminals stand untracked now.
  state.untracked.clear();
  for (const id of [...listed.keys()].filter((listedId) => !isTracked(holding, listedId))) {
    if (state.pendingSpawns > 0) {
      // It may be the terminal a pending spawn started, whose answer has not reached its entry yet.
      state.untracked.add(id);
    } else {
      releaseUntracked(holding, { connection, id });
    }
  }
}

function reconnected(holding: Holding, connection: HolderConnection): void {
  const { state, deps } = holding;
  const isSameHolder = connection.identity.instance === state.instance;
  deps.logger.info("reconnected to the terminal holder", {
    instance: connection.identity.instance,
    pid: connection.identity.pid,
    isSameHolder,
  });
  state.connection = connection;
  state.holderProcess = holderProcessOf(holding, connection.identity.pid);
  state.outage = undefined;
  if (isSameHolder) {
    resumeSameHolder(holding, connection);
  } else {
    endEveryProcess(holding);
    state.instance = connection.identity.instance;
    state.left.clear();
    state.untracked.clear();
  }
  state.released.clear();
  state.listener?.answered({ isNew: !isSameHolder });
}

/** Within the window a retry comes soon, and past it, in the background, less often. */
function retryDelayOf(holding: Holding, outage: { readonly since: number }): number {
  const { clock, limits } = holding.deps;
  if (clock.monotonicMs() - outage.since < limits.reconnectWindowMs) {
    return limits.retryMs;
  }
  return limits.backgroundRetryMs;
}

function handleReconnectFailure(holding: Holding, error: unknown): void {
  const { state, deps } = holding;
  state.isConnecting = false;
  deps.logger.error("terminal holder reconnect failed unexpectedly", { error });
  if (state.isDetached || state.connection !== undefined) {
    return;
  }
  state.link = undefined;
  endIfWindowPassed(holding);
  scheduleRetry(holding);
}

function scheduleRetry(holding: Holding): void {
  const { state, deps } = holding;
  const { outage } = state;
  if (state.isDetached || outage === undefined || state.retry !== undefined) {
    return;
  }
  state.retry = deps.clock.setTimer(retryDelayOf(holding, outage), () => {
    state.retry = undefined;
    void tryReconnect(holding).catch((error: unknown) => {
      handleReconnectFailure(holding, error);
    });
  });
}

/**
 * Past the window, seats end ONLY when the host says no process has the holder's pid, or the welcome's pid could name
 * none (`holder-presence.service.ts`). A live holder stalled on a loaded machine keeps every seat alive while retrying
 * in the background, and so does one the host cannot answer for: an answer that says nothing is never read as gone.
 */
function endIfWindowPassed(holding: Holding): void {
  const { state, deps } = holding;
  const { outage } = state;
  if (outage === undefined || outage.hasEndedSeats) {
    return;
  }
  if (deps.clock.monotonicMs() - outage.since < deps.limits.reconnectWindowMs) {
    return;
  }
  const reading = holderReading(holding);
  if (reading !== "gone") {
    logKept(holding, reading);
    return;
  }
  outage.hasEndedSeats = true;
  deps.logger.error("the terminal holder stayed unreachable; every seat it held has ended", {
    pid: holderPidOf(holding),
    windowMs: deps.limits.reconnectWindowMs,
  });
  endEveryProcess(holding);
}

async function tryReconnect(holding: Holding): Promise<void> {
  const { state } = holding;
  if (state.isConnecting || state.isDetached) {
    return;
  }
  state.isConnecting = true;
  const { link, events } = openLink(holding);
  const connected = await holding.deps.holder.connect(events);
  state.isConnecting = false;
  if (state.isDetached) {
    if (connected.ok) {
      connected.value.detach();
    }
    return;
  }
  if (connected.ok) {
    reconnected(holding, connected.value);
    bind(holding, { link, connection: connected.value });
    return;
  }
  state.link = undefined;
  tellUnreportable(holding);
  endIfWindowPassed(holding);
  scheduleRetry(holding);
}

/** Tells whoever listens that no terminal's exit is reportable now: the holder stopped answering. */
function tellUnreportable(holding: Holding): void {
  for (const entry of [...holding.state.entries.values()]) {
    for (const listener of [...entry.unreportable]) {
      listener();
    }
  }
}

function disconnected(holding: Holding, cause: HolderDisconnect): void {
  const { state, deps } = holding;
  state.connection = undefined;
  state.link = undefined;
  if (state.isDetached) {
    return;
  }
  if (cause.kind === "superseded") {
    // Another daemon took the holder, which only a second daemon on the same root can do: the seats are
    // its now, so this one lets go of them and sends nothing more.
    state.isDetached = true;
    deps.logger.error("another feature daemon took the terminal holder; this one no longer drives its seats");
    return;
  }
  deps.logger.warn("the connection to the terminal holder dropped; reconnecting", { reason: cause.reason });
  state.outage = {
    since: deps.clock.monotonicMs(),
    loggedWrites: new Set(),
    hasEndedSeats: false,
    loggedReadings: new Set(),
  };
  // No exit is reported until a holder answers again: a seat waiting on one only to settle a proven end need not.
  tellUnreportable(holding);
  void tryReconnect(holding).catch((error: unknown) => {
    handleReconnectFailure(holding, error);
  });
}

function hear(holding: Holding, link: Link, event: () => void): void {
  if (holding.state.link !== link) {
    return;
  }
  if (!link.isBound) {
    link.early.push(event);
    return;
  }
  event();
}

/** The connection is answered and its terminals are known: what it said meanwhile is heard now, in order. */
export function bind(
  holding: Holding,
  answered: { readonly link: Link; readonly connection: HolderConnection },
): void {
  const { link, connection } = answered;
  holding.state.connection = connection;
  link.isBound = true;
  for (const event of link.early.splice(0)) {
    event();
  }
}

/** A new link, which replaces the last: from here only it is heard. */
export function openLink(holding: Holding): { readonly link: Link; readonly events: HolderEvents } {
  const link: Link = { isBound: false, early: [] };
  holding.state.link = link;
  const events: HolderEvents = {
    outputGap: (id: number): void => hear(holding, link, () => markGap(holding, id)),
    output: (id: number, chunk: Uint8Array): void =>
      hear(holding, link, () => {
        const entry = holding.state.entries.get(id);
        if (entry === undefined) {
          unclaimedOf(holding, id)?.chunks.push(chunk);
        } else {
          receive(entry, chunk);
        }
      }),
    exited: (id: number, exit: SeatExit): void =>
      hear(holding, link, () => {
        const entry = holding.state.entries.get(id);
        if (entry === undefined) {
          const kept = unclaimedOf(holding, id);
          if (kept !== undefined) {
            kept.exit = exit;
          }
        } else {
          finish(entry, exit);
        }
      }),
    stopping: (deadlineMs: number): void =>
      hear(holding, link, () => {
        holding.deps.logger.warn("the terminal holder is stopping, and every seat with it", { deadlineMs });
        holding.state.listener?.stopping();
      }),
    disconnected: (cause: HolderDisconnect): void => hear(holding, link, () => disconnected(holding, cause)),
  };
  return { link, events };
}
