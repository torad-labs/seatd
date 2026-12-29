import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { InboxFolder } from "./inbox-folder.port.ts";
import type { InboxListener } from "./inbox-listener.port.ts";
import type { InboxSeats } from "./inbox-seats.port.ts";
import { createInboxSockets, type InboxSockets } from "./inbox-sockets.service.ts";
import type { InputWatch } from "./messaging-state.service.ts";
import type { PipeSession } from "./pipe-session.port.ts";
import type { TurnEntry } from "./turn-entry.port.ts";
import type { TurnInboxRepository } from "./turn-inbox.repository.ts";
import { TURN_INBOX_KEPT_MS } from "./turn-inbox.types.ts";

/** Reconcile on startup, lifecycle changes, renames and profile reloads. Only failed work and
 * surviving pipe processes which have not registered again require a follow-up. */
const RETRY_MS = 1000;
const PRUNE_INTERVAL_MS = 3_600_000;

interface InboxRuntimeDeps {
  readonly watchInput: InputWatch;
  changes(changed: () => void): () => void;
  readonly seats: InboxSeats;
  readonly listener: InboxListener;
  readonly folder: InboxFolder;
  readonly entry: TurnEntry;
  readonly pipeSession: PipeSession;
  /** The turn inbox's store. */
  readonly inbox: TurnInboxRepository;
  readonly ids: Pick<IdSource, "uuid">;
  /** SHA-256 of a text, as lowercase hex: each message's `textHash`. */
  sha256(text: string): string;
  readonly clock: Clock;
  readonly logger: Logger;
  isReady(): boolean;
}

interface InboxRuntime {
  changed(): void;
  reloaded(): void;
  pathOf(name: SeatName): string | undefined;
  arm(): void;
  settled(): Promise<void>;
  stop(): Promise<void>;
}

interface LookLoop {
  timer: TimerId | undefined;
  looking: Promise<void> | undefined;
  isStopped: boolean;
  prune: TimerId | undefined;
  hasChanged: boolean;
  hasReloaded: boolean;
}

async function runLook(parts: LookParts): Promise<void> {
  const { loop } = parts;
  if (!loop.prune) {
    prune(parts);
  }
  await refresh(parts);
}

function prune(parts: LookParts): void {
  const { deps, sockets, loop } = parts;
  if (loop.isStopped || !deps.isReady()) {
    return;
  }
  loop.prune = deps.clock.setTimer(PRUNE_INTERVAL_MS, (): void => prune(parts));
  const cutoff = deps.clock.now() - TURN_INBOX_KEPT_MS;
  try {
    deps.inbox.prune(cutoff);
    sockets.forgetOver(cutoff);
  } catch (error) {
    deps.logger.error("the inbox could not prune finished messages", { error });
  }
}

async function refresh({ sockets, loop }: LookParts): Promise<void> {
  const reloaded = loop.hasReloaded;
  loop.hasReloaded = false;
  await sockets.reconcile();
  if (!loop.isStopped) {
    if (reloaded) {
      sockets.tick();
    } else {
      sockets.startOpened();
    }
  }
}

interface LookParts {
  readonly deps: InboxRuntimeDeps;
  readonly sockets: InboxSockets;
  readonly loop: LookLoop;
}

function scheduleNextLook(parts: LookParts, delay: number): void {
  const { deps, loop } = parts;
  if (loop.isStopped) {
    return;
  }
  loop.timer = deps.clock.setTimer(delay, (): void => {
    loop.timer = undefined;
    if (!deps.isReady()) {
      scheduleNextLook(parts, RETRY_MS);
      return;
    }
    loop.hasChanged = false;
    let failed = false;
    loop.looking = runLook(parts)
      .catch((error: unknown): void => {
        failed = true;
        deps.logger.error("the inbox could not look at the seats; looking again", { error });
      })
      .finally((): void => {
        loop.looking = undefined;
        if (loop.hasChanged) {
          scheduleNextLook(parts, 0);
        } else if (failed || parts.sockets.needsRetry()) {
          scheduleNextLook(parts, RETRY_MS);
        }
      });
  });
}

function socketsOf(deps: InboxRuntimeDeps, loop: LookLoop): InboxSockets {
  return createInboxSockets({
    seats: deps.seats,
    watchInput: deps.watchInput,
    listener: deps.listener,
    folder: deps.folder,
    entry: deps.entry,
    pipeSession: deps.pipeSession,
    inbox: deps.inbox,
    newId: (): string => deps.ids.uuid(),
    sha256: (text: string): string => deps.sha256(text),
    clock: deps.clock,
    logger: deps.logger,
    isReady: (): boolean => !loop.isStopped && deps.isReady(),
  });
}

function createInboxRuntime(deps: InboxRuntimeDeps): InboxRuntime {
  let stopping: Promise<void> | undefined;
  const loop: LookLoop = {
    timer: undefined,
    looking: undefined,
    isStopped: false,
    hasChanged: false,
    hasReloaded: false,
    prune: undefined,
  };
  const sockets = socketsOf(deps, loop);
  const parts = { deps, sockets, loop };
  let unsubscribe: (() => void) | undefined;
  function changed(): void {
    if (loop.hasChanged || loop.isStopped) {
      return;
    }
    loop.hasChanged = true;
    if (!loop.looking) {
      if (loop.timer !== undefined) {
        deps.clock.clearTimer(loop.timer);
      }
      scheduleNextLook(parts, 0);
    }
  }
  return {
    changed,
    reloaded(): void {
      loop.hasReloaded = true;
      changed();
    },
    pathOf: (name: SeatName): string | undefined => sockets.pathOf(name),
    arm: (): void => {
      unsubscribe = deps.changes(changed);
      scheduleNextLook(parts, 0);
    },
    settled: async (): Promise<void> => {
      await loop.looking;
      await sockets.settled();
    },
    stop: (): Promise<void> => {
      if (stopping !== undefined) {
        return stopping;
      }
      loop.isStopped = true;
      unsubscribe?.();
      if (loop.prune !== undefined) {
        deps.clock.clearTimer(loop.prune);
      }
      if (loop.timer !== undefined) {
        deps.clock.clearTimer(loop.timer);
        loop.timer = undefined;
      }
      stopping = Promise.all([sockets.stop(), loop.looking]).then((): void => undefined);
      return stopping;
    },
  };
}

export type { InboxRuntime, InboxRuntimeDeps };
export { createInboxRuntime };
