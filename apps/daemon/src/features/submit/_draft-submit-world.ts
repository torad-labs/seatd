import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { createSeatInputGate, type SeatInputGate } from "#kernel/seat-input-gate.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDraftSubmitService } from "./draft-submit.service.ts";
import { type DraftSubmitVerbs, draftSubmitVerbs } from "./draft-submit-verbs.handler.ts";
import { INPUT_UNAVAILABLE } from "./input-line.policy.ts";
import { createScreenObserverMemory, type ScreenObserverMemory } from "./screen-observer.memory.ts";
import type { WaitFailure, WaitOptions } from "./screen-observer.port.ts";
import { createSeatKeyboardMemory, type SeatKeyboardMemory } from "./seat-keyboard.memory.ts";
import type { InputLine, ScreenHash, SeatGone, SubmitLimits } from "./submit.types.ts";
import type { EntryView } from "./turn-entry.types.ts";
import type { TurnScreen } from "./turn-screen.port.ts";

/** The connection every call here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

/*
 * One seat drawing an input box, its program answering Enter as the test says, under a manual clock: what the draft
 * submit's tests drive. The screen and the keyboard are the in-memory ports at full strength; the seat's program, the
 * edge, is played here.
 */

const MAX_CLOCK_STEPS = 10_000;
const MICROTASK_TURNS = 200;
const START_MS = 1000;
const WAIT_MS = 2000;
const POLL_MS = 5;
const ENTER = "\r";
/** The wire's draft id: the first 16 hex digits of the text's SHA-256, written out here so the tests pin it. */
const DRAFT_ID_DIGITS = 16;
/** Eight parts of eight hex digits: 64, as SHA-256 writes. Each part starts from its own seed. */
const DIGEST_PARTS = 8;
const DIGEST_SEED = 7;
const DIGEST_BASE = 131;
/** Below 2^28, so each part is at most 7 hex digits and padded to 8. */
const DIGEST_MODULUS = 268_435_399;
const DIGEST_PART_DIGITS = 8;
const HEX_RADIX = 16;
const HOST = { kind: "host" } as const;

const limits: SubmitLimits = { maxAttempts: 3, waitMs: WAIT_MS, pollMs: POLL_MS };

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name ${raw} is not canonical`);
  }
  return parsed.value;
}

const seat: SeatName = seatNamed("builder-a");

/**
 * What the seat's program does with Enter on a box holding text: takes the text as a turn and empties the box, takes
 * it only after some milliseconds, leaves it (busy with something that takes no turn), opens a dialog, or exits.
 */
type OnEnter =
  | { readonly kind: "takes" }
  | { readonly kind: "takesAfter"; readonly ms: number }
  | { readonly kind: "ignores" }
  | { readonly kind: "opensDialog" }
  | { readonly kind: "exits" };

interface DraftWorld {
  readonly clock: ManualClock;
  readonly keyboard: SeatKeyboardMemory;
  readonly screen: ScreenObserverMemory;
  readonly gate: SeatInputGate;
  readonly verbs: DraftSubmitVerbs;
  /** Everything the seat's terminal received, one string per write. */
  received(): readonly string[];
  /** The box's text, as the program holds it. */
  box(): string;
  /** Shows a new box text, as a person typing or another writer would. */
  setBox(text: string): void;
}

/**
 * The seat as it starts: what its box holds, what the frame shows around it, and what its program does with Enter;
 * whether its profile names an input box, and the seats the handler is told are shells or pipe seats.
 */
interface DraftWorldOptions {
  readonly box?: string;
  readonly view?: EntryView;
  readonly onEnter?: OnEnter;
  readonly hasInputBox?: boolean;
  /** The box is scrolled past its text's start, so the frame shows only its last rows: `box` is those rows. */
  readonly isScrolled?: boolean;
  readonly shellSeats?: readonly SeatName[];
  readonly pipeSeats?: readonly SeatName[];
}

/** The program's state: its box's text and what the frame shows around it. */
interface Program {
  box: string;
  view: EntryView;
  isScrolled: boolean;
}

/** Runs the clock's timers until `pending` settles. */
async function settle<Settled>(clock: ManualClock, pending: Promise<Settled>): Promise<Settled> {
  let outcome: { readonly value: Settled } | { readonly error: unknown } | undefined;
  void pending.then(
    (value: Settled): void => {
      outcome = { value };
    },
    (error: unknown): void => {
      outcome = { error };
    },
  );
  const isSettled = (): boolean => outcome !== undefined;
  for (let step = 0; step < MAX_CLOCK_STEPS; step += 1) {
    for (let turn = 0; turn < MICROTASK_TURNS && !isSettled(); turn += 1) {
      await Promise.resolve();
    }
    if (outcome !== undefined) {
      if ("error" in outcome) {
        throw outcome.error;
      }
      return outcome.value;
    }
    if (!clock.runNextTimer()) {
      throw new Error("the draft submit is waiting with no timer pending");
    }
  }
  throw new Error("the draft submit never settled");
}

/**
 * A stand-in for SHA-256 that, like it, is 64 lowercase hex digits and differs for different text. Runtime APIs live
 * in adapters, so the feature's tests do not reach Bun's hasher; the e2e test pins the real SHA-256.
 */
function sha256(text: string): string {
  const seeds = Array.from(
    { length: DIGEST_PARTS },
    (_unused: unknown, part: number): number => DIGEST_SEED + part,
  );
  return seeds
    .map((seed: number): string => {
      const digest = [...text].reduce(
        (hash: number, unit: string): number =>
          (hash * DIGEST_BASE + (unit.codePointAt(0) ?? 0)) % DIGEST_MODULUS,
        seed,
      );
      return digest.toString(HEX_RADIX).padStart(DIGEST_PART_DIGITS, "0");
    })
    .join("");
}

/** The id the wire gives a draft whose text is `text`: its digest's first 16 hex digits. */
function idOf(text: string): string {
  return sha256(text).slice(0, DRAFT_ID_DIGITS);
}

function turnScreenOf(screen: ScreenObserverMemory, program: Program): TurnScreen {
  return {
    readInputLine: (target: SeatName): Result<InputLine, SeatGone> => screen.readInputLine(target),
    readHash: (target: SeatName): Result<ScreenHash, SeatGone> => screen.readHash(target),
    waitForChange: (target: SeatName, options: WaitOptions): Promise<Result<ScreenHash, WaitFailure>> =>
      screen.waitForChange(target, options),
    readEntryView: (target: SeatName): Result<EntryView, SeatGone> => {
      if (!screen.readHash(target).ok) {
        return err({ kind: "seatGone", seat: target });
      }
      return ok(program.view);
    },
  };
}

/** The box as the reader sees it: no text is drawn while a dialog has focus or no box is drawn. */
function draw(screen: ScreenObserverMemory, program: Program): void {
  let line: InputLine = INPUT_UNAVAILABLE;
  if (program.view === "clear") {
    line = program.box;
  }
  screen.show(seat, line);
}

/** The seat's program, answering Enter on a box holding text as `onEnter` says, and nothing else. */
function play(
  parts: {
    readonly clock: ManualClock;
    readonly keyboard: SeatKeyboardMemory;
    readonly screen: ScreenObserverMemory;
  },
  options: { readonly program: Program; readonly onEnter: OnEnter },
): void {
  const { clock, keyboard, screen } = parts;
  const { program, onEnter } = options;
  const take = (): void => {
    program.box = "";
    draw(screen, program);
  };
  keyboard.onKeys((_target: SeatName, keys: string): void => {
    if (keys !== ENTER || program.box === "") {
      return;
    }
    switch (onEnter.kind) {
      case "takes":
        take();
        return;
      case "takesAfter":
        clock.setTimer(onEnter.ms, take);
        return;
      case "opensDialog":
        program.view = "dialog";
        draw(screen, program);
        return;
      case "exits":
        keyboard.removeSeat(seat);
        screen.removeSeat(seat);
        return;
      case "ignores":
        return;
      default: {
        const unreachable: never = onEnter;
        throw new Error(`unreachable program answer ${JSON.stringify(unreachable)}`);
      }
    }
  });
}

function verbsOf(
  parts: { readonly clock: ManualClock; readonly keyboard: SeatKeyboardMemory; readonly gate: SeatInputGate },
  options: DraftWorldOptions & { readonly screen: TurnScreen; readonly program: Program },
): DraftSubmitVerbs {
  const { program } = options;
  const shells = new Set(options.shellSeats ?? []);
  const pipes = new Set(options.pipeSeats ?? []);
  const hasInputBox = options.hasInputBox ?? true;
  const service = createDraftSubmitService({
    keyboard: parts.keyboard,
    screen: options.screen,
    clock: parts.clock,
    limits,
    seatInput: parts.gate,
    hasInputBox: (): boolean => hasInputBox,
    isInputBoxScrolled: (): boolean => program.isScrolled,
    sha256,
  });
  return draftSubmitVerbs({
    seats: {
      isShellSeat: (target: SeatName): boolean => shells.has(target),
      isPipeSeat: (target: SeatName): boolean => pipes.has(target),
    },
    draftSubmit: service,
  });
}

function draftWorld(options: DraftWorldOptions = {}): DraftWorld {
  const clock = createManualClock({ startMs: START_MS });
  const keyboard = createSeatKeyboardMemory();
  const screen = createScreenObserverMemory();
  const gate = createSeatInputGate();
  const program: Program = {
    box: options.box ?? "",
    view: options.view ?? "clear",
    isScrolled: options.isScrolled ?? false,
  };
  keyboard.addSeat(seat);
  draw(screen, program);
  play({ clock, keyboard, screen }, { program, onEnter: options.onEnter ?? { kind: "takes" } });
  const verbs = verbsOf(
    { clock, keyboard, gate },
    { ...options, screen: turnScreenOf(screen, program), program },
  );
  return {
    clock,
    keyboard,
    screen,
    gate,
    verbs,
    received: (): readonly string[] => keyboard.sent(seat),
    box: (): string => program.box,
    setBox: (text: string): void => {
      program.box = text;
      draw(screen, program);
    },
  };
}

/** A look at the seat's box, as the host asks it: no `draft`, so no key. */
function lookAt(world: DraftWorld, target: SeatName = seat): Promise<VerbReply> {
  return settle(
    world.clock,
    world.verbs.submitDraft.run({
      connectionLost: KEPT_CONNECTION,
      principal: HOST,
      args: { seat: target, draft: undefined },
    }),
  );
}

/** A press on the draft whose id the caller saw. */
function pressOn(world: DraftWorld, draft: string, target: SeatName = seat): Promise<VerbReply> {
  return settle(
    world.clock,
    world.verbs.submitDraft.run({
      connectionLost: KEPT_CONNECTION,
      principal: HOST,
      args: { seat: target, draft },
    }),
  );
}

export type { DraftWorld, DraftWorldOptions };
export { draftWorld, ENTER, HOST, idOf, lookAt, pressOn, seat, seatNamed, settle, WAIT_MS };
