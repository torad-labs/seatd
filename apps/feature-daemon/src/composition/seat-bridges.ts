import type { EventService } from "#features/events/events.service.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { inputComposerOf } from "#features/harnesses/input-composer.policy.ts";
import { createScreenService, type ScreenService } from "#features/screen/screen.service.ts";
import type { ScreenEngineFactory } from "#features/screen/screen-engine-factory.port.ts";
import type { SeatRepository } from "#features/seats/seat.repository.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import type { SeatRecord } from "#features/seats/seat.types.ts";
import type { SeatNotices } from "#features/seats/seat-notices.port.ts";
import type { ScreenDrawing, SeatScreens } from "#features/seats/seat-screens.port.ts";
import type { TerminalReplay } from "#features/seats/terminal-holder.port.ts";
import { createDraftSubmitService, type DraftSubmitService } from "#features/submit/draft-submit.service.ts";
import { isInputBoxScrolled } from "#features/submit/input-line.policy.ts";
import type { SeatKeyboard } from "#features/submit/seat-keyboard.port.ts";
import { createSubmitService, type SubmitService } from "#features/submit/submit.service.ts";
import type { SubmitLimits } from "#features/submit/submit.types.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { InputBox, InputComposer } from "#kernel/input-box.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ServerSeatChanges } from "#server/feature-ports.port.ts";
import { createScreenObserverBridge } from "./screen-observer-bridge.ts";
import { frameOf } from "./turn-frame.ts";
import { createTurnScreenBridge } from "./turn-screen-bridge.ts";

/*
 * The bridges the root writes between the seat service and the features beside it: events, screens
 * and submit, and the feed of seat changes the server's waiting calls watch. The root builds the seats graph from them (`daemon-seats.ts`), and the server's test
 * world builds its own from the same ones, over its doubles (`server-world/memory-core.memory.ts`).
 */

function notifyingScreens(inner: SeatScreens, changed: (seat: SeatName) => void): SeatScreens {
  return {
    open: (seat: SeatName, size: GridSize): void => {
      inner.open(seat, size);
      changed(seat);
    },
    feed: (seat: SeatName, chunk: Uint8Array): Uint8Array => inner.feed(seat, chunk),
    resize: (seat: SeatName, size: GridSize): void => {
      inner.resize(seat, size);
    },
    reset: (seat: SeatName): void => {
      inner.reset(seat);
      changed(seat);
    },
    markTruncated: (seat: SeatName): void => {
      inner.markTruncated(seat);
      changed(seat);
    },
    close: (seat: SeatName): void => {
      inner.close(seat);
      changed(seat);
    },
    freeze: (seat: SeatName): void => {
      inner.freeze(seat);
      changed(seat);
    },
    checkpoint: (seat: SeatName): ScreenDrawing | undefined => inner.checkpoint(seat),
    restore: (seat: SeatName, replay: TerminalReplay): void => {
      inner.restore(seat, replay);
      changed(seat);
    },
  };
}

/**
 * The slot the seat service fills as soon as it exists. The screen service hands terminal replies
 * back to the seat's PTY through the seat service's reply, which does not exist yet; replies only
 * arise from feeding a live seat, so the slot is full before any reply can come.
 */
export interface ReplySlot {
  sink: Pick<SeatService, "reply"> | undefined;
}

export function createReplySlot(): ReplySlot {
  return { sink: undefined };
}

/** What the screen service is built from: the screen library, the events it feeds, and the reply slot. */
export interface SeatScreenServiceDeps {
  readonly engines: ScreenEngineFactory;
  readonly events: EventService;
  readonly replies: ReplySlot;
  readonly clock: Clock;
  readonly logger: Logger;
}

/**
 * The screen service hands terminal replies back to the seat's PTY through the seat service's reply.
 * A reply answers the program's own query, so it never waits for a seat's input turn the way keys do,
 * and it reaches the process as a terminal reply, never as the caller's input.
 */
export function createSeatScreenService(deps: SeatScreenServiceDeps): ScreenService {
  const { events, replies, logger } = deps;
  return createScreenService({
    engines: deps.engines,
    events: { output: events.output, hashChanged: events.hashChanged },
    replies: {
      send: (seat: SeatName, bytes: Uint8Array): void => {
        if (replies.sink === undefined) {
          logger.error("terminal reply before the seat service exists", { seat });
          return;
        }
        replies.sink.reply(seat, bytes);
      },
    },
    clock: deps.clock,
    logger,
  });
}

/** The screen operations the seat service drives, and only those. */
export function seatScreensOf(screens: ScreenService): SeatScreens {
  return {
    open: screens.open,
    feed: screens.feed,
    resize: screens.resize,
    reset: screens.reset,
    markTruncated: screens.markTruncated,
    close: screens.close,
    freeze: screens.freeze,
    checkpoint: screens.checkpoint,
    restore: screens.restore,
  };
}

/**
 * The seat changes a waiting extension call watches (`ServerSeatChanges`). The seat service writes its
 * registry and drives its screens through the feed's two wrappers, and each tells the watchers of that
 * seat after the change, in the same turn, so every state a seat passes through is seen. A watcher or
 * record listener that throws is logged and never reaches the seat service, whose transition goes on:
 * they observe a change already committed, so none of them can stop a kill, a token's revocation or the
 * watchers after it.
 */
export interface SeatChangeFeed extends ServerSeatChanges {
  /** The one listener told each record the registry commits, or `undefined` once the seat is removed. */
  onRecord(listener: (seat: SeatName, record: SeatRecord | undefined) => void): void;
  /** The registry the seat service writes, telling the feed after each put and remove. */
  registryOf(inner: SeatRepository): SeatRepository;
  /** The screens the seat service drives, telling the feed after each open, restore and close. */
  screensOf(inner: SeatScreens): SeatScreens;
}

export function createSeatChangeFeed(logger: Logger): SeatChangeFeed {
  let notify: (seat: SeatName, record: SeatRecord | undefined) => void = (): void => undefined;
  const watchers = new Map<SeatName, Set<() => void>>();
  function tell(seat: SeatName, onChange: () => void): void {
    try {
      onChange();
    } catch (error) {
      logger.error("a seat change watcher threw", { seat, error });
    }
  }
  function changed(seat: SeatName): void {
    const watching = watchers.get(seat);
    if (watching === undefined) {
      return;
    }
    for (const onChange of [...watching]) {
      tell(seat, onChange);
    }
  }
  function recorded(seat: SeatName, record: SeatRecord | undefined): void {
    tell(seat, () => notify(seat, record));
  }
  function watch(seat: SeatName, onChange: () => void): () => void {
    const watching = watchers.get(seat) ?? new Set<() => void>();
    watchers.set(seat, watching);
    watching.add(onChange);
    return (): void => {
      watching.delete(onChange);
      if (watching.size === 0 && watchers.get(seat) === watching) {
        watchers.delete(seat);
      }
    };
  }
  return {
    watch,
    onRecord: (listener: (seat: SeatName, record: SeatRecord | undefined) => void): void => {
      notify = listener;
    },
    registryOf: (inner: SeatRepository): SeatRepository => ({
      get: (seat: SeatName): SeatRecord | undefined => inner.get(seat),
      put: (record: SeatRecord): void => {
        inner.put(record);
        recorded(record.seat, record);
        changed(record.seat);
      },
      remove: (seat: SeatName): void => {
        inner.remove(seat);
        recorded(seat, undefined);
        changed(seat);
      },
      live: (): readonly SeatRecord[] => inner.live(),
      count: (): number => inner.count(),
    }),
    screensOf: (inner: SeatScreens): SeatScreens => notifyingScreens(inner, changed),
  };
}

/** The seat service's notices of a seat starting, its leader changing and exiting, which events hands to the seat's observers. */
export function seatNoticesOf(events: EventService): SeatNotices {
  return {
    started: events.started,
    spawned: events.spawned,
    replaced: events.replaced,
    exited: events.exited,
  };
}

/** What submit is built from: the seats it types into, the screens it watches, and its turn and limits. */
export interface SeatSubmitDeps {
  readonly seats: SeatService;
  readonly screens: ScreenService;
  readonly seatInput: SeatInputGate;
  /** The harness a seat runs, whose profile says where its input box is drawn. */
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  readonly clock: Clock;
  readonly limits: SubmitLimits;
  readonly logger?: Logger | undefined;
}

/**
 * The submit service, typing through the seat service's turnless write: submit takes the seat's
 * input turn itself, once for the whole loop. It reads the input line inside the box the seat's
 * harness profile draws, or in the composer its screen-state rules mark.
 */
export function createSeatSubmit(deps: SeatSubmitDeps): SubmitService {
  const { seats, screens } = deps;
  const keyboard: SeatKeyboard = {
    sendBytes: (seat: SeatName, bytes: Uint8Array): ReturnType<SeatKeyboard["sendBytes"]> =>
      seats.writeNow(seat, bytes),
  };
  return createSubmitService({
    keyboard,
    screen: createScreenObserverBridge({
      screens,
      logger: deps.logger,
      boxOf: (seat: SeatName): InputBox | undefined => deps.harnessOf(seat)?.inputBox,
      composerOf: (seat: SeatName): InputComposer | undefined => inputComposerOf(deps.harnessOf(seat)),
    }),
    clock: deps.clock,
    limits: deps.limits,
    echoPatternOf: (seat: SeatName): RegExp | undefined => deps.harnessOf(seat)?.inputBox?.echoPattern,
    seatInput: deps.seatInput,
  });
}

/**
 * The draft submit, pressing its one Enter through the seat service's turnless write inside the seat's input turn,
 * which it takes itself. It reads the frame as the turn entry does: the box the seat's harness profile names, and
 * whether a dialog has focus, and whether the box is scrolled past its text's start, as the turn entry's `boxOf`
 * judges a partial box. A seat whose profile names no box is refused before anything is read. A draft's id comes from
 * the SHA-256 of its text.
 */
export function createSeatDraftSubmit(deps: SeatSubmitDeps): DraftSubmitService {
  const { seats } = deps;
  return createDraftSubmitService({
    keyboard: {
      sendBytes: (seat: SeatName, bytes: Uint8Array): ReturnType<SeatKeyboard["sendBytes"]> =>
        seats.writeNow(seat, bytes),
    },
    screen: createTurnScreenBridge({ screens: deps.screens, harnessOf: deps.harnessOf }),
    clock: deps.clock,
    limits: deps.limits,
    seatInput: deps.seatInput,
    hasInputBox: (seat: SeatName): boolean => deps.harnessOf(seat)?.inputBox !== undefined,
    isInputBoxScrolled: (seat: SeatName): boolean => {
      const turn = frameOf(deps.screens, seat, deps.harnessOf(seat));
      return turn !== undefined && isInputBoxScrolled(turn.frame, turn.box);
    },
    sha256: (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex"),
  });
}
