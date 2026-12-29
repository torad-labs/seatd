import { INBOX_REFUSAL } from "@seatd/protocol/inbox";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createInboxSocketHandler, type InboxConnection } from "./inbox-connection.service.ts";
import type { InboxFolder } from "./inbox-folder.port.ts";
import type { InboxListener, RunningInboxListener } from "./inbox-listener.port.ts";
import { discoverOpenSeats, restoreWaiting, settleEndedRuns } from "./inbox-recovery.service.ts";
import type { InboxSeat, InboxSeats } from "./inbox-seats.port.ts";
import {
  clearStaleSocket,
  isEntryInUse,
  linkAliases,
  prepareInboxFolder,
  unlinkAliases,
} from "./inbox-socket-folder.service.ts";
import type { InputWatch } from "./messaging-state.service.ts";
import { createPipeQueue } from "./pipe-queue.service.ts";
import type { PipeSession } from "./pipe-session.port.ts";
import type { TurnEntry } from "./turn-entry.port.ts";
import type { TurnInboxRepository } from "./turn-inbox.repository.ts";
import { createTurnQueue } from "./turn-queue.service.ts";
import type { TurnQueue } from "./turn-queue-state.service.ts";

interface LiveSocket {
  unwatch(): void;
  readonly run: number;
  readonly queue: TurnQueue;
  readonly listener: RunningInboxListener;
  readonly connections: Set<InboxConnection>;
  readonly aliases: Set<string>;
}

interface InboxSocketsDeps {
  readonly watchInput: InputWatch;
  readonly seats: InboxSeats;
  readonly listener: InboxListener;
  readonly folder: InboxFolder;
  readonly entry: TurnEntry;
  readonly pipeSession: PipeSession;
  readonly inbox: TurnInboxRepository;
  newId(): string;
  sha256(text: string): string;
  readonly clock: Clock;
  readonly logger: Logger;
  isReady(): boolean;
}

interface InboxSockets {
  startOpened(): void;
  needsRetry(): boolean;
  reconcile(): Promise<void>;
  tick(): void;
  forgetOver(cutoff: number): void;
  settled(): Promise<void>;
  stop(): Promise<void>;
  pathOf(name: string): string | undefined;
}

function queueFor(deps: InboxSocketsDeps, seat: InboxSeat): TurnQueue {
  const shared = {
    seat: seat.key,
    clock: deps.clock,
    logger: deps.logger,
    inbox: deps.inbox,
    run: seat.run,
    waiting: restoreWaiting({ ...deps, now: (): number => deps.clock.now() }, seat),
    isCurrent: (): boolean => deps.seats.runOf(seat.key) === seat.run,
    isClosing: (): boolean => deps.seats.isClosing(seat.key),
    onAccepted: (): void => deps.seats.inputAccepted(seat.key),
    newId: (): string => deps.newId(),
    sha256: (text: string): string => deps.sha256(text),
    isReady: (): boolean => deps.isReady(),
  };
  if (seat.isPipe) {
    return createPipeQueue({ ...shared, session: deps.pipeSession });
  }
  return createTurnQueue({ ...shared, entry: deps.entry });
}

/** Opens the seat's socket and seals it 0600, or says why it could not, to be tried again at the next reconcile. */
async function open(
  deps: InboxSocketsDeps,
  state: SocketsState,
  seat: InboxSeat,
): Promise<LiveSocket | undefined> {
  const path = deps.folder.socketPathOf(seat.key);
  if (!(await clearStaleSocket(deps, state, { seat, path }))) {
    return undefined;
  }
  const socket = { queue: queueFor(deps, seat), connections: new Set<InboxConnection>() };
  const bound = await deps.listener.listen(
    path,
    createInboxSocketHandler({ ...socket, logger: deps.logger }),
  );
  if (!bound.ok) {
    deps.logger.warn("the inbox socket did not bind; trying again", {
      seat: seat.key,
      path,
      detail: bound.error.detail,
    });
    return undefined;
  }
  const sealed = deps.folder.seal(path);
  if (!sealed.ok) {
    deps.logger.warn("the inbox socket could not be sealed 0600; closing it", {
      seat: seat.key,
      ...sealed.error,
    });
    await bound.value.stop();
    deps.folder.remove(seat.key);
    return undefined;
  }
  const unwatch = deps.watchInput(seat.key, socket.queue.ready);
  return { ...socket, unwatch, run: seat.run, listener: bound.value, aliases: new Set() };
}

function close(
  deps: InboxSocketsDeps,
  closing: { readonly seat: SeatName; readonly socket: LiveSocket; readonly reason?: string | undefined },
): Promise<void> {
  const { seat, socket, reason } = closing;
  socket.unwatch();
  deps.folder.remove(seat);
  for (const alias of socket.aliases) {
    deps.folder.remove(alias);
  }
  if (reason === undefined) {
    socket.queue.detach();
  } else {
    socket.queue.seatEnded(reason);
  }
  for (const connection of [...socket.connections]) {
    connection.end();
  }
  return socket.listener.stop();
}

interface SocketsState {
  readonly opened: Set<LiveSocket>;
  hasFailed: boolean;
  readonly sockets: Map<SeatName, LiveSocket>;
  readonly candidates: Set<SeatName>;
  hasDiscovered: boolean;
  isPrepared: boolean;
  isStopped: boolean;
}

async function closeOld(
  deps: InboxSocketsDeps,
  state: SocketsState,
  listed: readonly InboxSeat[],
): Promise<void> {
  const live = new Map(listed.map((seat) => [seat.key, seat]));
  await Promise.all(
    [...state.sockets].map(async ([key, socket]): Promise<void> => {
      const current = live.get(key);
      if (current?.run === socket.run && current.canTakeTurns) {
        return;
      }
      state.sockets.delete(key);
      state.opened.delete(socket);
      state.candidates.add(key);
      let reason: string = INBOX_REFUSAL.seatGone;
      if (current?.run === socket.run) {
        reason = INBOX_REFUSAL.noInputBox;
      }
      await close(deps, { seat: key, socket, reason });
    }),
  );
}

async function reconcile(deps: InboxSocketsDeps, state: SocketsState): Promise<void> {
  if (state.isStopped || !deps.isReady()) {
    return;
  }
  state.hasFailed = false;
  if (!state.hasDiscovered) {
    state.hasDiscovered = discoverOpenSeats(deps, state.candidates);
  }
  let listed = deps.seats.list();
  await closeOld(deps, state, listed);
  const now = (): number => deps.clock.now();
  const isReady = (): boolean => !state.isStopped && deps.isReady();
  if (state.candidates.size > 0) {
    await settleEndedRuns(
      { seats: deps.seats, inbox: deps.inbox, logger: deps.logger, now, isReady },
      state.candidates,
    );
    // Settling waited on the host, so seats may have started or ended since the table was built.
    listed = deps.seats.list();
  }
  if (!isReady()) {
    return;
  }
  if (!(state.isPrepared || prepareInboxFolder(deps, state))) {
    return;
  }
  // A name may have moved from one running seat to another, so every name given up is unlinked before any is linked.
  for (const seat of listed) {
    const live = state.sockets.get(seat.key);
    if (live !== undefined) {
      unlinkAliases(deps, seat, live);
    }
  }
  await Promise.all(
    listed
      .filter((seat) => seat.canTakeTurns)
      .map(async (seat): Promise<void> => {
        const live = state.sockets.get(seat.key);
        if (live !== undefined) {
          linkAliases(deps, seat, live);
          state.hasFailed ||= seat.names.some((name) => name !== seat.key && !live.aliases.has(name));
          return;
        }
        const socket = await open(deps, state, seat).catch((error: unknown): undefined => {
          deps.logger.error("the inbox could not open a seat's socket", { seat: seat.key, error });
        });
        if (socket === undefined) {
          state.candidates.add(seat.key);
          state.hasFailed = true;
        } else {
          if (!isReady()) {
            await close(deps, { seat: seat.key, socket });
            return;
          }
          state.sockets.set(seat.key, socket);
          state.opened.add(socket);
          linkAliases(deps, seat, socket);
          state.hasFailed ||= seat.names.some((name) => name !== seat.key && !socket.aliases.has(name));
        }
      }),
  );
}

function createInboxSockets(deps: InboxSocketsDeps): InboxSockets {
  const sockets = new Map<SeatName, LiveSocket>();
  const state: SocketsState = {
    sockets,
    candidates: new Set(),
    opened: new Set(),
    hasFailed: false,
    hasDiscovered: false,
    isPrepared: false,
    isStopped: false,
  };
  let running: Promise<void> | undefined;
  return {
    reconcile: (): Promise<void> => {
      // Two reconciles at once would open a seat's socket twice.
      running ??= reconcile(deps, state).finally((): void => {
        running = undefined;
      });
      return running;
    },
    needsRetry: (): boolean =>
      !(state.hasDiscovered && state.isPrepared) || state.hasFailed || state.candidates.size > 0,
    startOpened(): void {
      for (const socket of state.opened) {
        socket.queue.tick();
      }
      state.opened.clear();
    },
    tick: (): void => {
      state.opened.clear();
      for (const socket of sockets.values()) {
        socket.queue.tick();
      }
    },
    settled: async (): Promise<void> => {
      await running;
      await Promise.all([...sockets.values()].map((socket) => socket.queue.settled()));
    },
    forgetOver: (cutoff: number): void => {
      for (const socket of sockets.values()) {
        socket.queue.forgetOver(cutoff);
      }
    },
    stop: async (): Promise<void> => {
      state.isStopped = true;
      const live = [...sockets];
      sockets.clear();
      state.opened.clear();
      await Promise.all([
        ...live.map(([seat, socket]) => close(deps, { seat, socket })),
        ...live.map(([, socket]) => socket.queue.settled()),
        running,
      ]);
      deps.folder.release?.();
    },
    pathOf: (name: string): string | undefined => {
      if (!isEntryInUse(state, name)) {
        return undefined;
      }
      return deps.folder.socketPathOf(name);
    },
  };
}

export { createInboxSockets, type InboxSockets };
