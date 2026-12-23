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
  test("damage and hash track changed cells, not empty chunks, queries or mode changes", () => {
    using screen = open(options);
    expect(screen.engine.feed(new Uint8Array(0)).isDamaged).toBe(false);
    expect(screen.feed("hello")).toBe(true);
    const first = screen.engine.hash();
    expect(screen.feed("\u001b[6n")).toBe(false);
    expect(screen.feed("\u001b[?25l")).toBe(false);
    expect(screen.engine.hash()).toBe(first);
    screen.feed("\u001b[1;1Hhello");
    expect(screen.engine.hash()).toBe(first);
    expect(screen.feed("\r\nmore")).toBe(true);
    expect(screen.engine.hash()).not.toBe(first);
    expect(screen.engine.frame()).toBe("hello\nmore\n\n\n");
  });
}

function frameGridTests(options: ScreenEngineContractOptions): void {
  test("resizing and disposing one seat leaves the other seat's wide glyph and grid intact", () => {
    const engines = options.create();
    using screen = wrapEngine(engines.create(CANONICAL));
    using other = wrapEngine(engines.create(CANONICAL));
    screen.feed("界");
    other.feed("one\r\ntwo");
    expect(other.engine.frame()).toBe("one\ntwo\n\n\n");
    other.engine.resize({ cols: 20, rows: 2 });
    expect(other.engine.frame()).toBe("one\ntwo\n");
    other.engine[Symbol.dispose]();
    expect(() => other.engine.frame()).toThrow();
    expect(() => other.engine[Symbol.dispose]()).not.toThrow();
    expect(screen.engine.frame()).toBe("界\n\n\n\n");
    const [first] = screen.engine.cells();
    expect(first?.[0]).toMatchObject({ chars: "界", width: 2 });
    expect(first?.[1]).toMatchObject({ chars: "", width: 0 });
  });
}

function cursorModesAndRepliesTests(options: ScreenEngineContractOptions): void {
  test("split color, movement and position query give the zero-based cursor and a single one-based reply", () => {
    using screen = open(options);
    screen.feed("\u001b[3");
    screen.feed("1mabc\u001b[2;");
    screen.feed("5Hde\u001b");
    expect(screen.engine.cursor()).toEqual({ col: 6, row: 1 });
    expect(screen.replies()).toBe("");
    screen.feed("[6n");
    expect(screen.replies()).toBe("\u001b[2;7R");
    expect(screen.replies()).toBe("");
    expect(screen.engine.frame()).toBe("abc\n    de\n\n\n");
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
}

function escapeSequenceTests(options: ScreenEngineContractOptions): void {
  test("BEL and ST terminate even split strings and leave the next charset designation and text intact", () => {
    using screen = open(options);
    screen.feed("\u001b]0;title\u0007A\u001b]2;other\u001b\\B\u001b]0;sp");
    expect(screen.engine.frame()).toBe("AB\n\n\n\n");
    screen.feed("lit\u0007\u001b(BC\u001b(0");
    screen.feed("\u001b(BD");
    expect(screen.engine.frame()).toBe("ABCD\n\n\n\n");
  });
}

function heldUpdateTests(options: ScreenEngineContractOptions): void {
  test("a synchronized update holds only later chunks and releases all views exactly once", () => {
    using screen = open(options);
    expect(screen.engine.syncDeadlineMs()).toBeUndefined();
    expect(screen.engine.tick()).toEqual(NOTHING_FLUSHED);
    screen.feed(`a${BEGIN_SYNC}b\u001b[6n`);
    expect(screen.engine.frame()).toBe("ab\n\n\n\n");
    expect(screen.replies()).toBe("\u001b[1;3R");
    expect(screen.engine.syncDeadlineMs()).toBeGreaterThan(0);

    expect(screen.feed("\rheld\u001b[?25l\u001b[6n")).toBe(false);
    expect(screen.engine.frame()).toBe("ab\n\n\n\n");
    expect(screen.engine.cursor()).toEqual({ col: 2, row: 0 });
    expect(screen.engine.modes().isCursorVisible).toBe(true);
    expect(screen.replies()).toBe("");

    expect(screen.feed(END_SYNC)).toBe(true);
    expect(screen.engine.frame()).toBe("held\n\n\n\n");
    expect(screen.engine.cursor()).toEqual({ col: 4, row: 0 });
    expect(screen.engine.modes().isCursorVisible).toBe(false);
    expect(screen.replies()).toBe("\u001b[1;5R");
    expect(screen.engine.syncDeadlineMs()).toBeUndefined();
    expect(screen.engine.tick()).toEqual(NOTHING_FLUSHED);
  });
}

function deadlineFlushTests(options: ScreenEngineContractOptions): void {
  test("ending one update and starting another releases only the first frame until the deadline", async () => {
    using screen = open(options);
    screen.feed(BEGIN_SYNC);
    screen.feed(`one${END_SYNC}${BEGIN_SYNC}two`);
    screen.feed("!\u001b[6n");
    expect(screen.engine.frame()).toBe("one\n\n\n\n");
    expect(screen.replies()).toBe("");
    expect(screen.engine.syncDeadlineMs()).toBeDefined();
    await options.reachSyncDeadline(screen.engine);
    expect(screen.engine.tick()).toEqual({ isFlushed: true, isDamaged: true });
    expect(screen.engine.frame()).toBe("onetwo!\n\n\n\n");
    expect(screen.replies()).toBe("\u001b[1;8R");
    expect(screen.engine.tick()).toEqual(NOTHING_FLUSHED);
    expect(screen.replies()).toBe("");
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
