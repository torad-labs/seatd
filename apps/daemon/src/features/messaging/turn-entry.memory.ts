import type { SeatName } from "#kernel/seat-name.ts";
import type {
  TurnActivity,
  TurnEntry,
  TurnEntryAnswer,
  TurnEntryRequest,
  TurnErase,
  TurnInterrupt,
  TurnLook,
} from "./turn-entry.port.ts";
import { squeezed } from "./turn-queue-text.policy.ts";

/** One message the box took: its text, and whether the seat was idle when it went in. */
interface EnteredText {
  readonly text: string;
  readonly isSeatIdle: boolean;
}

/** What the box and the program hold, which the TurnEntry calls and the test's controls both work on. */
interface World {
  readonly entered: EnteredText[];
  /** The `resumeAt` of every entry asked for, in order. */
  readonly resumes: number[];
  queue: string[];
  box: string;
  activity: TurnActivity;
  isQuestionShown: boolean;
  isStarting: boolean;
  isFailing: boolean;
  isFailingAfterEnter: boolean;
  isDialogOnEnter: boolean;
  isConfusing: boolean;
  /** An entry that waits after typing begins, and how to let it go. */
  hold: Promise<TurnEntryAnswer | undefined> | undefined;
  breakage: "none" | "beforeTyping" | "afterTyping";
  isEnded: boolean;
  interruptCount: number;
}

function held(reason: string, box?: string): Promise<TurnEntryAnswer> {
  return Promise.resolve({ kind: "held", reason, box });
}

/** A hold met before typing: what an earlier attempt left in the box is still there, as the terminal adapter says. */
function heldKeeping(reason: string, request: TurnEntryRequest): Promise<TurnEntryAnswer> {
  if (request.resumeAt > 0) {
    return Promise.resolve({ kind: "held", reason, typedPieces: request.resumeAt });
  }
  return held(reason);
}

/** The reason nothing can be typed now, when there is one. */
function holdOf(world: World, request: TurnEntryRequest): Promise<TurnEntryAnswer> | undefined {
  if (world.isQuestionShown) {
    return heldKeeping("question-open", request);
  }
  if (world.isStarting) {
    return heldKeeping("program-starting", request);
  }
  if (world.box !== "") {
    return held("draft-in-box", world.box);
  }
  return undefined;
}

async function enter(world: World, request: TurnEntryRequest): Promise<TurnEntryAnswer> {
  world.resumes.push(request.resumeAt);
  if (world.isEnded || request.signal.aborted) {
    return { kind: "seatGone" };
  }
  const holding = holdOf(world, request);
  if (holding !== undefined) {
    return await holding;
  }
  if (world.breakage === "beforeTyping") {
    world.breakage = "none";
    throw new Error("the memory entry broke before typing");
  }
  request.onTyping();
  if (world.breakage === "afterTyping") {
    world.breakage = "none";
    throw new Error("the memory entry broke after typing began");
  }
  if (world.hold !== undefined) {
    const { hold } = world;
    world.hold = undefined;
    const released = await hold;
    if (released !== undefined) {
      return released;
    }
  }
  return typeInto(world, request);
}

/**
 * The text typed, what pressing Enter came to. Every way but a failed entry, whose piece was never seen, pressed
 * Enter, so its hook runs first.
 */
function typeInto(world: World, request: TurnEntryRequest): Promise<TurnEntryAnswer> {
  if (world.isConfusing) {
    world.isConfusing = false;
    request.onEnter();
    return Promise.resolve({ kind: "uncertain", reason: "box-changed-after-enter" });
  }
  if (world.isDialogOnEnter) {
    world.isDialogOnEnter = false;
    request.onEnter();
    world.isQuestionShown = true;
    return Promise.resolve({ kind: "heldAfterEnter", reason: "question-open" });
  }
  if (world.isFailingAfterEnter) {
    world.isFailingAfterEnter = false;
    request.onEnter();
    // The box kept the text past the deadline, and the slow program takes the turn right after the entry gave up.
    world.entered.push({ text: request.text, isSeatIdle: world.activity === "idle" });
    return Promise.resolve({
      kind: "refused",
      reason: "entry-failed",
      detail: "the box kept the text after Enter, which was pressed once",
    });
  }
  if (world.isFailing) {
    world.isFailing = false;
    return Promise.resolve({ kind: "refused", reason: "entry-failed", detail: "a piece was never seen" });
  }
  request.onEnter();
  const isSeatIdle = world.activity === "idle";
  world.entered.push({ text: request.text, isSeatIdle });
  if (!isSeatIdle) {
    world.queue.push(request.text);
  }
  return Promise.resolve({ kind: "entered", isSeatIdle });
}

function look(world: World): Promise<TurnLook> {
  if (world.isEnded) {
    return Promise.resolve({ kind: "seatGone" });
  }
  const { activity: shown } = world;
  let activity = shown;
  if (world.isQuestionShown) {
    activity = "waiting";
  }
  if (world.box === "") {
    return Promise.resolve({ kind: "seen", box: { kind: "empty" }, activity });
  }
  return Promise.resolve({
    kind: "seen",
    box: { kind: "text", text: world.box, isPartial: false },
    activity,
  });
}

/** A message here is one piece, so the pieces an interrupted entry typed of it are the whole text. */
function erase(world: World, text: string): Promise<TurnErase> {
  if (world.isEnded) {
    return Promise.resolve({ kind: "seatGone" });
  }
  if (squeezed(world.box) !== squeezed(text)) {
    return Promise.resolve({ kind: "notErased", detail: "the box holds more than that text" });
  }
  world.box = "";
  return Promise.resolve({ kind: "erased" });
}

function interrupt(world: World): Promise<TurnInterrupt> {
  if (world.isEnded) {
    return Promise.resolve({ kind: "refused", reason: "seat-gone" });
  }
  if (world.isQuestionShown || world.activity === "waiting") {
    return Promise.resolve({ kind: "refused", reason: "question-open" });
  }
  if (world.activity !== "working") {
    return Promise.resolve({ kind: "refused", reason: "not-working" });
  }
  world.interruptCount += 1;
  world.activity = "idle";
  return Promise.resolve({ kind: "sent" });
}

/** The test's controls over the world, beside the port's four calls. */
function controlsOf(world: World): Omit<TurnEntryMemory, keyof TurnEntry> {
  return {
    box: (): string => world.box,
    entered: (): readonly EnteredText[] => world.entered,
    resumes: (): readonly number[] => world.resumes,
    inProgram: (): readonly string[] => world.queue,
    interrupts: (): number => world.interruptCount,
    setBox: (text: string): void => {
      world.box = text;
    },
    setActivity: (activity: TurnActivity): void => {
      world.activity = activity;
    },
    showQuestion: (isShown: boolean): void => {
      world.isQuestionShown = isShown;
    },
    setStarting: (isStarting: boolean): void => {
      world.isStarting = isStarting;
    },
    openDialogOnNextEnter: (): void => {
      world.isDialogOnEnter = true;
    },
    holdNextEntry: (): ((answer?: TurnEntryAnswer) => void) => {
      let release: (answer?: TurnEntryAnswer) => void = (): void => undefined;
      world.hold = new Promise<TurnEntryAnswer | undefined>((resolve) => {
        release = resolve;
      });
      return release;
    },
    confuseNextEntry: (): void => {
      world.isConfusing = true;
    },
    breakNextEntry: (options?: { readonly isBeforeTyping?: boolean }): void => {
      world.breakage = "afterTyping";
      if (options?.isBeforeTyping === true) {
        world.breakage = "beforeTyping";
      }
    },
    failNextEntry: (options?: { readonly isAfterEnter?: boolean }): void => {
      if (options?.isAfterEnter === true) {
        world.isFailingAfterEnter = true;
        return;
      }
      world.isFailing = true;
    },
    moveQueuedBack: (): void => {
      world.box = [...world.queue, world.box].filter((part) => part !== "").join("\n");
      world.queue = [];
    },
    finishTurn: (): void => {
      world.activity = "idle";
      world.queue = [];
    },
    end: (): void => {
      world.isEnded = true;
    },
  };
}

/**
 * The box at the seam's edge, in memory, for the queue and connection tests: a seat whose box is empty, holds a
 * draft, shows a question or is still starting, that is working or idle, takes a text as entered, can fail an
 * entry, and can move the texts it queued back into its box as Claude Code does.
 */
export interface TurnEntryMemory extends TurnEntry {
  /** What the box holds now. */
  box(): string;
  /** Every text entered, in order. */
  entered(): readonly EnteredText[];
  /** The `resumeAt` each entry was asked with, in order, whether or not it typed. */
  resumes(): readonly number[];
  /** The texts the program holds in its own queue (entered while it was not idle), oldest first. */
  inProgram(): readonly string[];
  interrupts(): number;
  /** Puts a draft in the box, as he types at the desk; "" clears the box. */
  setBox(text: string): void;
  setActivity(activity: TurnActivity): void;
  showQuestion(isShown: boolean): void;
  setStarting(isStarting: boolean): void;
  /** The next entry presses Enter and a dialog opens instead of the program taking the message. */
  openDialogOnNextEnter(): void;
  /**
   * The next entry begins typing (its hook runs) and then waits, as an entry in the middle of its pieces does, until
   * the returned release runs: with `entered`, or with what the test says the entry came to.
   */
  holdNextEntry(): (answer?: TurnEntryAnswer) => void;
  /** The next entry presses Enter and the box shows something else afterwards: `uncertain`. */
  confuseNextEntry(): void;
  /** The next entry begins typing and then raises an error, or raises it before typing when `isBeforeTyping`. */
  breakNextEntry(options?: { readonly isBeforeTyping?: boolean }): void;
  /**
   * The next entry types its text and erases it again: refused `entry-failed`, as the terminal adapter would. With
   * `isAfterEnter` it presses Enter, the box keeps the text past the deadline (refused `entry-failed` too), and the
   * slow program takes the turn right after.
   */
  failNextEntry(options?: { readonly isAfterEnter?: boolean }): void;
  /** Claude Code moves every message in its queue back into the box, joined by newlines in front of what is there. */
  moveQueuedBack(): void;
  /** The program ends the running turn and takes up what it queued: the seat is idle with its queue run. */
  finishTurn(): void;
  /** The seat ends: every call answers that it is gone. */
  end(): void;
}

export function createTurnEntryMemory(): TurnEntryMemory {
  const world: World = {
    entered: [],
    resumes: [],
    queue: [],
    box: "",
    activity: "idle",
    isQuestionShown: false,
    isStarting: false,
    isFailing: false,
    isFailingAfterEnter: false,
    isDialogOnEnter: false,
    isConfusing: false,
    hold: undefined,
    breakage: "none",
    isEnded: false,
    interruptCount: 0,
  };
  return {
    enter: (_seat: SeatName, request: TurnEntryRequest): Promise<TurnEntryAnswer> => enter(world, request),
    look: (): Promise<TurnLook> => look(world),
    erase: (_seat: SeatName, text: string): Promise<TurnErase> => erase(world, text),
    interrupt: (): Promise<TurnInterrupt> => interrupt(world),
    ...controlsOf(world),
  };
}

export type { EnteredText };
