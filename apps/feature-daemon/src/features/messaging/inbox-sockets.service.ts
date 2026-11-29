import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createInboxSocketHandler, type InboxConnection } from "./inbox-connection.service.ts";
import type { InboxFolder } from "./inbox-folder.port.ts";
import type { InboxListener, RunningInboxListener } from "./inbox-listener.port.ts";
import { discoverOpenSeats, restoreWaiting, settleEndedRuns } from "./inbox-recovery.service.ts";
import type { InboxSeat, InboxSeats } from "./inbox-seats.port.ts";
import { createPipeQueue } from "./pipe-queue.service.ts";
import type { PipeSession } from "./pipe-session.port.ts";
import type { TurnEntry } from "./turn-entry.port.ts";
import type { TurnInboxRepository } from "./turn-inbox.repository.ts";
import { createTurnQueue } from "./turn-queue.service.ts";
import type { TurnQueue } from "./turn-queue-state.service.ts";

const SEAT_GONE = "seat-gone";
const NO_INPUT_BOX = "no-input-box";

interface LiveSocket {
  readonly run: number;
  readonly queue: TurnQueue;
  readonly listener: RunningInboxListener;
  readonly connections: Set<InboxConnection>;
  readonly aliases: Set<string>;
}

interface InboxSocketsDeps {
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
  start(): void;
  reconcile(): Promise<void>;
  tick(): void;
  forgetOver(cutoff: number): void;
  settled(): Promise<void>;
  stop(): Promise<void>;
  pathOf(name: string): string | undefined;
}

/** A socket may outlive the seat run it was bound for. */
function isCurrent(seats: InboxSeats, seat: InboxSeat): boolean {
  if (seats.runOf !== undefined) {
    return seats.runOf(seat.key) === seat.run;
  }
  return seats.list().find((row) => row.key === seat.key)?.run === seat.run;
}

function queueFor(deps: InboxSocketsDeps, seat: InboxSeat): TurnQueue {
  const shared = {
    seat: seat.key,
    clock: deps.clock,
    logger: deps.logger,
    inbox: deps.inbox,
    run: seat.run,
    waiting: restoreWaiting({ ...deps, now: (): number => deps.clock.now() }, seat),
    isCurrent: (): boolean => isCurrent(deps.seats, seat),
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
async function open(deps: InboxSocketsDeps, seat: InboxSeat): Promise<LiveSocket | undefined> {
  const path = deps.folder.socketPathOf(seat.key);
  const socket = { queue: queueFor(deps, seat), connections: new Set<InboxConnection>() };
  const bound = await deps.listener.listen(path, createInboxSocketHandler(socket));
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
  return { ...socket, run: seat.run, listener: bound.value, aliases: new Set() };
}

function linkAliases(deps: InboxSocketsDeps, seat: InboxSeat, socket: LiveSocket): void {
  const wanted = seat.names.filter((name) => name !== seat.key);
  for (const alias of wanted) {
    if (!socket.aliases.has(alias)) {
      const linked = deps.folder.link(alias, seat.key);
      if (linked.ok) {
        socket.aliases.add(alias);
      } else {
        deps.logger.warn("the inbox alias could not be linked", { seat: seat.key, alias, ...linked.error });
      }
    }
  }
  for (const alias of [...socket.aliases]) {
    if (!wanted.includes(alias)) {
      deps.folder.remove(alias);
      socket.aliases.delete(alias);
    }
  }
}

function close(
  deps: InboxSocketsDeps,
  closing: { readonly seat: SeatName; readonly socket: LiveSocket; readonly reason?: string | undefined },
): Promise<void> {
  const { seat, socket, reason } = closing;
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
  readonly sockets: Map<SeatName, LiveSocket>;
  readonly candidates: Set<SeatName>;
  hasDiscovered: boolean;
  isStopped: boolean;
}

async function closeOld(deps: InboxSocketsDeps, state: SocketsState): Promise<void> {
  const live = new Map(deps.seats.list().map((seat) => [seat.key, seat]));
  await Promise.all(
    [...state.sockets].map(async ([key, socket]): Promise<void> => {
      const current = live.get(key);
      if (current?.run === socket.run && current.canTakeTurns) {
        return;
      }
      state.sockets.delete(key);
      state.candidates.add(key);
      let reason: string = SEAT_GONE;
      if (current?.run === socket.run) {
        reason = NO_INPUT_BOX;
      }
      await close(deps, { seat: key, socket, reason });
    }),
  );
}

async function reconcile(deps: InboxSocketsDeps, state: SocketsState): Promise<void> {
  if (state.isStopped || !deps.isReady()) {
    return;
  }
  if (!state.hasDiscovered) {
    state.hasDiscovered = discoverOpenSeats(deps, state.candidates);
  }
  await closeOld(deps, state);
  const now = (): number => deps.clock.now();
  const isReady = (): boolean => !state.isStopped && deps.isReady();
  await settleEndedRuns(
    { seats: deps.seats, inbox: deps.inbox, logger: deps.logger, now, isReady },
    state.candidates,
  );
  if (!isReady()) {
    return;
  }
  await Promise.all(
    deps.seats
      .list()
      .filter((seat) => seat.canTakeTurns)
      .map(async (seat): Promise<void> => {
        const live = state.sockets.get(seat.key);
        if (live !== undefined) {
          linkAliases(deps, seat, live);
          return;
        }
        state.candidates.add(seat.key);
        const socket = await open(deps, seat).catch((error: unknown): undefined => {
          deps.logger.error("the inbox could not open a seat's socket", { seat: seat.key, error });
        });
        if (socket !== undefined) {
          if (!isReady()) {
            await close(deps, { seat: seat.key, socket });
            return;
          }
          state.sockets.set(seat.key, socket);
          linkAliases(deps, seat, socket);
        }
      }),
  );
}

function createInboxSockets(deps: InboxSocketsDeps): InboxSockets {
  const sockets = new Map<SeatName, LiveSocket>();
  const state: SocketsState = { sockets, candidates: new Set(), hasDiscovered: false, isStopped: false };
  let running: Promise<void> | undefined;
  return {
    start: (): void => {
      const prepared = deps.folder.prepare();
      if (!prepared.ok) {
        deps.logger.error("the inbox folder could not be prepared", { ...prepared.error });
        return;
      }
      const left = deps.folder.entries();
      if (left.ok) {
        for (const name of left.value) {
          deps.folder.remove(name);
        }
      }
    },
    reconcile: (): Promise<void> => {
      // Two reconciles at once would open a seat's socket twice.
      running ??= reconcile(deps, state).finally((): void => {
        running = undefined;
      });
      return running;
    },
    tick: (): void => {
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
      await Promise.all([
        ...live.map(([seat, socket]) => close(deps, { seat, socket })),
        ...live.map(([, socket]) => socket.queue.settled()),
        running,
      ]);
    },
    pathOf: (name: string): string | undefined => {
      for (const [key, socket] of sockets) {
        if (key === name || socket.aliases.has(name)) {
          return deps.folder.socketPathOf(name);
        }
      }
      return undefined;
    },
  };
}

export { createInboxSockets, type InboxSockets };
