import { describe, expect, test } from "bun:test";
import type { GridSize } from "#kernel/grid-size.ts";
import type { TickOutcome } from "./screen.types.ts";
import type { ScreenEngine, ScreenEngineFactory } from "./screen-engine-factory.port.ts";

const CANONICAL: GridSize = { cols: 20, rows: 4 };
const BEGIN_SYNC = "\u001b[?2026h";
const END_SYNC = "\u001b[?2026l";
const NOTHING_FLUSHED: TickOutcome = { isFlushed: false, isDamaged: false };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One test's screen, with the two reads every test makes. */
interface OpenScreen extends Disposable {
  readonly engine: ScreenEngine;
  feed(text: string): boolean;
  replies(): string;
}

function wrapEngine(engine: ScreenEngine): OpenScreen {
  return {
    engine,
    feed: (text: string): boolean => engine.feed(encoder.encode(text)).isDamaged,
    replies: (): string => decoder.decode(engine.takeReplies()),
    [Symbol.dispose]: (): void => {
      engine[Symbol.dispose]();
    },
  };
}

// Each test opens its own screen: an adapter's integration tests run concurrently, so a screen
// shared through a hook would be swapped under a test that awaits its deadline.
function open(options: ScreenEngineContractOptions): OpenScreen {
  return wrapEngine(options.create().create(CANONICAL));
}

function frameTextTests(options: ScreenEngineContractOptions): void {
  test("text becomes one right-trimmed row per grid row", () => {
    using screen = open(options);
    screen.feed("one\r\ntwo");
    expect(screen.engine.frame()).toBe("one\ntwo\n\n\n");
  });

  test("printed text damages the screen", () => {
    using screen = open(options);
    expect(screen.feed("hello")).toBe(true);
  });

  test("a feed that changes no cell reports no damage and keeps the hash", () => {
    using screen = open(options);
    screen.feed("hello");
    const hash = screen.engine.hash();
    expect(screen.feed("\u001b[6n")).toBe(false);
    expect(screen.feed("\u001b[?25l")).toBe(false);
    expect(screen.engine.hash()).toBe(hash);
  });

  test("the hash stays with an unchanged frame and moves with a changed one", () => {
    using screen = open(options);
    screen.feed("hello");
    const first = screen.engine.hash();
    screen.feed("\u001b[1;1Hhello");
    expect(screen.engine.hash()).toBe(first);
    screen.feed("\r\nmore");
    expect(screen.engine.hash()).not.toBe(first);
  });

  test("an empty chunk changes nothing", () => {
    using screen = open(options);
    expect(screen.engine.feed(new Uint8Array(0)).isDamaged).toBe(false);
    screen.feed("after");
    expect(screen.engine.frame()).toBe("after\n\n\n\n");
  });
}

function frameGridTests(options: ScreenEngineContractOptions): void {
  test("a wide glyph is a leader cell and a spacer", () => {
    using screen = open(options);
    screen.feed("界");
    const [first] = screen.engine.cells();
    expect(first?.[0]).toMatchObject({ chars: "界", width: 2 });
    expect(first?.[1]).toMatchObject({ chars: "", width: 0 });
  });

  test("a resize keeps the frame to the new grid", () => {
    using screen = open(options);
    screen.feed("one\r\ntwo");
    screen.engine.resize({ cols: 20, rows: 2 });
    expect(screen.engine.frame()).toBe("one\ntwo\n");
  });

  test("each screen is its own, so one seat's output never reaches another's frame", () => {
    using screen = open(options);
    using other = open(options);
    screen.feed("mine");
    other.feed("theirs");
    expect(screen.engine.frame()).toBe("mine\n\n\n\n");
    expect(other.engine.frame()).toBe("theirs\n\n\n\n");
  });

  test("a disposed screen refuses every call, and disposing twice is harmless", () => {
    using disposable = options.create().create(CANONICAL);
    disposable[Symbol.dispose]();
    expect(() => disposable.frame()).toThrow();
    expect(() => disposable[Symbol.dispose]()).not.toThrow();
  });
}

function cursorModesAndRepliesTests(options: ScreenEngineContractOptions): void {
  test("the cursor is reported in columns and rows from zero", () => {
    using screen = open(options);
    screen.feed("abc\r\nde");
    expect(screen.engine.cursor()).toEqual({ col: 2, row: 1 });
  });

  test("the modes report the alternate screen, cursor visibility and bracketed paste", () => {
    using screen = open(options);
    expect(screen.engine.modes()).toEqual({
      isAlternateScreen: false,
      isCursorVisible: true,
      isBracketedPaste: false,
    });
    screen.feed("\u001b[?1049h\u001b[?25l\u001b[?2004h");
    expect(screen.engine.modes()).toEqual({
      isAlternateScreen: true,
      isCursorVisible: false,
      isBracketedPaste: true,
    });
  });

  test("a cursor-position query is answered once, through takeReplies", () => {
    using screen = open(options);
    screen.feed("hi\u001b[6n");
    expect(screen.replies()).toBe("\u001b[1;3R");
    expect(screen.replies()).toBe("");
  });
}

function escapeSequenceTests(options: ScreenEngineContractOptions): void {
  test("a control sequence split across feeds takes effect when its last byte arrives", () => {
    using screen = open(options);
    screen.feed("\u001b[3");
    screen.feed("1mA\u001b[2;");
    screen.feed("5HB");
    expect(screen.engine.frame()).toBe("A\n    B\n\n\n");
  });

  test("a lone escape at the end of a feed starts the next feed's sequence", () => {
    using screen = open(options);
    screen.feed("x\u001b");
    screen.feed("[6n");
    expect(screen.replies()).toBe("\u001b[1;2R");
    expect(screen.engine.frame()).toBe("x\n\n\n\n");
  });

  test("a string sequence prints nothing, whether ended by BEL, by ST or in a later feed", () => {
    using screen = open(options);
    screen.feed("\u001b]0;title\u0007A\u001b]2;other\u001b\\B\u001b]0;sp");
    screen.feed("lit\u0007C");
    expect(screen.engine.frame()).toBe("ABC\n\n\n\n");
  });

  test("a charset designation prints nothing", () => {
    using screen = open(options);
    screen.feed("\u001b(BA\u001b(0");
    screen.feed("\u001b(BB");
    expect(screen.engine.frame()).toBe("AB\n\n\n\n");
  });
}

function heldUpdateTests(options: ScreenEngineContractOptions): void {
  test("with no update open there is no deadline, and a tick flushes nothing", () => {
    using screen = open(options);
    screen.feed("plain");
    expect(screen.engine.syncDeadlineMs()).toBeUndefined();
    expect(screen.engine.tick()).toEqual(NOTHING_FLUSHED);
  });

  test("the rest of the chunk that begins it is parsed at once, queries included", () => {
    using screen = open(options);
    screen.feed(`a${BEGIN_SYNC}b\u001b[6n`);
    expect(screen.engine.frame()).toBe("ab\n\n\n\n");
    expect(screen.replies()).toBe("\u001b[1;3R");
    expect(screen.engine.syncDeadlineMs()).toBeGreaterThan(0);
  });

  test("a later chunk is held whole: its text, cursor, modes and queries all wait", () => {
    using screen = open(options);
    screen.feed(`x${BEGIN_SYNC}`);
    expect(screen.feed("\rheld\u001b[?25l\u001b[6n")).toBe(false);
    expect(screen.engine.frame()).toBe("x\n\n\n\n");
    expect(screen.engine.cursor()).toEqual({ col: 1, row: 0 });
    expect(screen.engine.modes().isCursorVisible).toBe(true);
    expect(screen.replies()).toBe("");
  });

  test("a chunk that ends it flushes it at once with its replies, leaving nothing for the deadline", () => {
    using screen = open(options);
    screen.feed(BEGIN_SYNC);
    screen.feed("held\u001b[6n");
    expect(screen.feed(END_SYNC)).toBe(true);
    expect(screen.engine.frame()).toBe("held\n\n\n\n");
    expect(screen.replies()).toBe("\u001b[1;5R");
    expect(screen.engine.syncDeadlineMs()).toBeUndefined();
    expect(screen.engine.tick()).toEqual(NOTHING_FLUSHED);
  });
}

function deadlineFlushTests(options: ScreenEngineContractOptions): void {
  test("a chunk that ends it and begins another releases up to the new begin and holds the rest", async () => {
    using screen = open(options);
    screen.feed(BEGIN_SYNC);
    screen.feed(`one${END_SYNC}${BEGIN_SYNC}two`);
    expect(screen.engine.frame()).toBe("one\n\n\n\n");
    expect(screen.engine.syncDeadlineMs()).toBeDefined();
    await options.reachSyncDeadline(screen.engine);
    expect(screen.engine.tick()).toEqual({ isFlushed: true, isDamaged: true });
    expect(screen.engine.frame()).toBe("onetwo\n\n\n\n");
    expect(screen.engine.syncDeadlineMs()).toBeUndefined();
  });

  test("at the deadline, the tick flushes what was held and its replies", async () => {
    using screen = open(options);
    screen.feed(BEGIN_SYNC);
    screen.feed("held\u001b[6n");
    await options.reachSyncDeadline(screen.engine);
    expect(screen.engine.tick()).toEqual({ isFlushed: true, isDamaged: true });
    expect(screen.engine.frame()).toBe("held\n\n\n\n");
    expect(screen.replies()).toBe("\u001b[1;5R");
    expect(screen.engine.syncDeadlineMs()).toBeUndefined();
  });

  test("a held update that only flips a mode flushes without damage", async () => {
    using screen = open(options);
    screen.feed(BEGIN_SYNC);
    screen.feed("\u001b[?25l");
    await options.reachSyncDeadline(screen.engine);
    expect(screen.engine.tick()).toEqual({ isFlushed: true, isDamaged: false });
    expect(screen.engine.modes().isCursorVisible).toBe(false);
  });

  test("an update that held no bytes flushes nothing at its deadline, and closes", async () => {
    using screen = open(options);
    screen.feed(BEGIN_SYNC);
    await options.reachSyncDeadline(screen.engine);
    expect(screen.engine.tick()).toEqual(NOTHING_FLUSHED);
    expect(screen.engine.syncDeadlineMs()).toBeUndefined();
  });
}

export interface ScreenEngineContractOptions {
  create(): ScreenEngineFactory;
  /**
   * Resolves once the engine's synchronized-update deadline has passed, so its tick flushes. The
   * native engine keeps a real 150 ms deadline, so its test waits on `syncDeadlineMs()`; the memory
   * double has no clock and flushes whenever it is ticked, so its test resolves at once.
   */
  reachSyncDeadline(engine: ScreenEngine): Promise<void>;
}

/**
 * The behavior every `ScreenEngine` keeps, which the screen service is written against. The memory
 * double's test and the rio-screen adapter's integration test both call it, so the double the
 * service's unit tests run on cannot drift from the native engine the daemon runs on.
 */
export function describeScreenEngineContract(
  adapterName: string,
  options: ScreenEngineContractOptions,
): void {
  describe(`ScreenEngine contract: ${adapterName}`, () => {
    describe("the frame", () => {
      frameTextTests(options);
      frameGridTests(options);
    });

    describe("the cursor, the modes and the replies", () => {
      cursorModesAndRepliesTests(options);
    });

    describe("escape sequences", () => {
      escapeSequenceTests(options);
    });

    describe("a synchronized update", () => {
      heldUpdateTests(options);
      deadlineFlushTests(options);
    });
  });
}
