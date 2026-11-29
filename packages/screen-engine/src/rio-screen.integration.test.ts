// Integration test: the real native library, asked questions and driven through its state. Build it first
// with build-native. The recorded sessions, the library lookup, the cell snapshot and the synchronized
// updates are in the files beside this one.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { decoder, encoder, TEST_TIMEOUT_MS } from "./_screen-test-support.ts";
import { RioScreen } from "./rio-screen.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const SHRUNK_COLS = 40;
const SHRUNK_ROWS = 10;
const ENLARGED_COLS = 100;
const ENLARGED_ROWS = 30;
// Colors a headless screen answers with when the program set none: @xterm/headless's default theme.
const BLACK = "rgb:0000/0000/0000";
const WHITE = "rgb:ffff/ffff/ffff";
const BEL = "\x07";
const ST = "\x1b\\";
const CAPTURE_TEST_LINES = 4;
const CSI = "\x1b[";
const CAPTURE_BYTE_LIMIT = 131_072;
const HISTORY_STRESS_LINES = 2000;
const HISTORY_STRESS_COLS = 200;

const repliesTo = (query: string): string => {
  using screen = new RioScreen({ cols: 80, rows: 24 });
  screen.feed(encoder.encode(query));
  return decoder.decode(screen.takeReplies());
};

describe("plain text scrollback capture", () => {
  test("captures retained rows in order without changing the viewport or its hash", () => {
    using screen = new RioScreen({ cols: 8, rows: 2, scrollback: 3 });
    screen.feed(encoder.encode("one\r\ntwo\r\nthree\r\nfour"));
    const before = screen.frame();
    const hash = screen.hash();
    expect(screen.capture(CAPTURE_TEST_LINES)).toEqual({
      text: "one\ntwo\nthree\nfour\n",
      isTruncated: false,
    });
    expect(screen.capture(2)).toEqual({ text: "three\nfour\n", isTruncated: true });
    expect(screen.frame()).toBe(before);
    expect(screen.hash()).toBe(hash);
  });

  test("bounds Unicode output by bytes while retaining the newest text", () => {
    using screen = new RioScreen({ cols: HISTORY_STRESS_COLS, rows: 2 });
    const row = "界".repeat(HISTORY_STRESS_COLS / 2);
    screen.feed(encoder.encode(`${`${row}\r\n`.repeat(HISTORY_STRESS_LINES)}THE-END`));
    const captured = screen.capture(HISTORY_STRESS_LINES);
    expect(encoder.encode(captured.text).byteLength).toBeLessThanOrEqual(CAPTURE_BYTE_LIMIT);
    expect(captured.text.endsWith("THE-END\n")).toBe(true);
    expect(captured.text).not.toContain("\ufffd");
    expect(captured.isTruncated).toBe(true);
  });

  test("a bounded history drops its oldest rows and alternate screens capture their visible text", () => {
    using screen = new RioScreen({ cols: 8, rows: 2, scrollback: 1 });
    screen.feed(encoder.encode("one\r\ntwo\r\nthree\r\nfour"));
    expect(screen.capture(CAPTURE_TEST_LINES).text).toBe("two\nthree\nfour\n");
    screen.feed(encoder.encode(`${CSI}?1049h${CSI}Hmenu`));
    expect(screen.capture(CAPTURE_TEST_LINES).text).toBe("menu\n\n");
  });
});

describe("the screen engine's answers", () => {
  test("answers a cursor position query with the cursor's position", () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    screen.feed(encoder.encode("\x1b[5;10H\x1b[6n"));
    expect(decoder.decode(screen.takeReplies())).toBe("\x1b[5;10R");
    expect(screen.takeReplies().length).toBe(0);
  });

  test("answers a device attributes query", () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    screen.feed(encoder.encode("\x1b[c"));
    const reply = decoder.decode(screen.takeReplies());
    expect(reply.startsWith("\x1b[?")).toBe(true);
    expect(reply.endsWith("c")).toBe(true);
  });

  test("returns every queued reply, however many one chunk produced", () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    const queries = 20_000;
    screen.feed(encoder.encode("\x1b[6n".repeat(queries)));
    expect(screen.takeReplies().length).toBe(queries * "\x1b[1;1R".length);
    expect(screen.takeReplies().length).toBe(0);
  });
});

describe("the screen engine's state", () => {
  test("reports the cursor and the alternate screen, cursor visibility and bracketed paste modes", () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    expect(screen.mode()).toEqual({
      isAlternateScreen: false,
      isCursorVisible: true,
      isBracketedPaste: false,
    });
    screen.feed(encoder.encode(["\x1b[5;10H", "\x1b[?1049h", "\x1b[?2004h", "\x1b[?25l"].join("")));
    expect(screen.mode()).toEqual({
      isAlternateScreen: true,
      isCursorVisible: false,
      isBracketedPaste: true,
    });
    expect(screen.cursor()).toEqual({ x: 9, y: 4 });
  });

  test("reports its current pen even when no cell carries the SGR state", () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    screen.feed(encoder.encode(`plain${CSI}1;31m`));

    expect(screen.pen()).toMatchObject({ fgKind: 1, fg: 1, isBold: true, isDefault: false });
    expect(screen.cells()[0]?.[0]?.style.isDefault).toBe(true);
  });

  test("keeps its text when resized and then shows the new number of rows", () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    screen.feed(encoder.encode("hello"));
    screen.resize(SHRUNK_COLS, SHRUNK_ROWS);
    const rows = screen.frame().split("\n");
    expect(rows[0]).toBe("hello");
    expect(rows.length).toBe(SHRUNK_ROWS + 1);
  });

  test("refuses every call once it is disposed, and disposing twice is harmless", () => {
    const screen = new RioScreen({ cols: 80, rows: 24 });
    screen[Symbol.dispose]();
    screen[Symbol.dispose]();
    expect(() => screen.hash()).toThrow("disposed");
    expect(() => screen.feed(encoder.encode("x"))).toThrow("disposed");
    expect(() => screen.syncDeadlineMs()).toThrow("disposed");
    expect(() => screen.tick()).toThrow("disposed");
  });

  test("rejects a grid it cannot hold", () => {
    expect(() => new RioScreen({ cols: 0, rows: 24 })).toThrow(RangeError);
    expect(() => new RioScreen({ cols: 80, rows: 70_000 })).toThrow(RangeError);
    expect(() => new RioScreen({ cols: 80.5, rows: 24 })).toThrow(RangeError);
  });
});

describe("the screen engine's answers to color and size queries", () => {
  test("answers the default foreground, background and cursor colors, in the query's own terminator", () => {
    expect(repliesTo(`\x1b]10;?${BEL}`)).toBe(`\x1b]10;${WHITE}${BEL}`);
    expect(repliesTo(`\x1b]11;?${ST}`)).toBe(`\x1b]11;${BLACK}${ST}`);
    expect(repliesTo(`\x1b]12;?${BEL}`)).toBe(`\x1b]12;${WHITE}${BEL}`);
  });

  test("answers palette queries from the ANSI colors, the cube and the gray ramp", () => {
    expect(repliesTo(`\x1b]4;1;?${BEL}`)).toBe(`\x1b]4;1;rgb:cccc/0000/0000${BEL}`);
    expect(repliesTo(`\x1b]4;196;?${BEL}`)).toBe(`\x1b]4;196;rgb:ffff/0000/0000${BEL}`);
    expect(repliesTo(`\x1b]4;244;?${BEL}`)).toBe(`\x1b]4;244;rgb:8080/8080/8080${BEL}`);
  });

  test("answers a color the program set with that color, and the default once it is reset", () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    screen.feed(
      encoder.encode(`\x1b]11;rgb:12/34/56${BEL}\x1b]11;?${BEL}\x1b]4;3;#abcdef${BEL}\x1b]4;3;?${BEL}`),
    );
    expect(decoder.decode(screen.takeReplies())).toBe(
      `\x1b]11;rgb:1212/3434/5656${BEL}\x1b]4;3;rgb:abab/cdcd/efef${BEL}`,
    );
    screen.feed(encoder.encode(`\x1b]111${BEL}\x1b]11;?${BEL}\x1b]104;3${BEL}\x1b]4;3;?${BEL}`));
    expect(decoder.decode(screen.takeReplies())).toBe(
      `\x1b]11;${BLACK}${BEL}\x1b]4;3;rgb:c4c4/a0a0/0000${BEL}`,
    );
  });

  test("answers a color query with the color as it stood when the query was parsed", () => {
    expect(repliesTo(`\x1b]11;?${BEL}\x1b]11;rgb:ff/ff/ff${BEL}`)).toBe(`\x1b]11;${BLACK}${BEL}`);
  });

  test("answers the text area in pixels as zero pixels, as its cells are zero pixels", () => {
    expect(repliesTo("\x1b[14t")).toBe("\x1b[4;0;0t");
    expect(repliesTo("\x1b[16t")).toBe("\x1b[6;0;0t");
  });

  test("answers the text area in characters with the grid", () => {
    using screen = new RioScreen({ cols: 80, rows: 24 });
    screen.resize(ENLARGED_COLS, ENLARGED_ROWS);
    screen.feed(encoder.encode("\x1b[18t"));
    expect(decoder.decode(screen.takeReplies())).toBe(`\x1b[8;${ENLARGED_ROWS};${ENLARGED_COLS}t`);
  });

  test("keeps the order of mixed queries", () => {
    expect(repliesTo(`\x1b[6n\x1b]11;?${BEL}\x1b[14t\x1b[6n`)).toBe(
      `\x1b[1;1R\x1b]11;${BLACK}${BEL}\x1b[4;0;0t\x1b[1;1R`,
    );
  });
});
