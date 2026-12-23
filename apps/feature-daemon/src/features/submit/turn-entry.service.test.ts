import { describe, expect, test } from "bun:test";
import { ENTER, hashOf, PASTE_END, PASTE_START, START_MS, seat, settle } from "./_submit-world.ts";
import { CLAUDE_RULE, enterIn, LONG_TEXT, pastedPieces } from "./_turn-entry-enter.ts";
import { SETTLE_MS } from "./_turn-entry-fixtures.ts";
import { type ClaudeWorld, claudeWorld } from "./_turn-entry-world.ts";

const ONE_NEWLINE = 1;
const PIECE_WITH_TWO_NEWLINES = 2;
const DEL = "\u007f";

function newlinesIn(text: string): number {
  return text.split("\n").length - 1;
}

function enterPresses(world: ClaudeWorld): number {
  return world.keyboard.sent(seat).filter((keys) => keys === ENTER).length;
}

describe("a whole message entered into a Claude-like box", () => {
  test("a 3,000-character, 30-line message goes in as pastes under the fold rule, each seen before the next, then Enter once", async () => {
    const world = claudeWorld();

    const { outcome, marks } = await enterIn(world, { text: LONG_TEXT });
    expect(outcome).toMatchObject({ kind: "entered", enterPresses: 1 });
    expect(outcome.screenHash).toBe(hashOf(world.screen));
    const sent = world.keyboard.sent(seat);
    expect(marks).toEqual([
      { phase: "typing", sent: [] },
      { phase: "enter", sent: sent.slice(0, -1) },
    ]);
    const pieces = pastedPieces(sent);
    expect(pieces.join("")).toBe(LONG_TEXT);
    expect(pieces.every((piece) => piece.length <= CLAUDE_RULE.maxChars)).toBe(true);
    expect(pieces.every((piece) => newlinesIn(piece) <= CLAUDE_RULE.maxNewlines)).toBe(true);
    expect(outcome.pieceCount).toBe(pieces.length);
    expect(sent.at(-1)).toBe(ENTER);
    expect(enterPresses(world)).toBe(1);
    // Each paste after the first arrived when the box showed every piece before it, whitespace aside.
    for (let index = 1; index < pieces.length; index += 1) {
      const before = (world.seenBeforeKeys[index] ?? "").replaceAll(/\s+/gu, "");
      expect(pieces.slice(0, index).join("").replaceAll(/\s+/gu, "").endsWith(before)).toBe(true);
      expect(before.length).toBeGreaterThan(0);
    }
    expect(world.turns).toEqual([LONG_TEXT]);
  });

  test("without a fold rule even more than two newlines reach the seat in one paste", async () => {
    const world = claudeWorld({ foldNewlines: Number.POSITIVE_INFINITY });
    const text = "Ship it.\nSecond\nThird\nFourth";
    const { outcome } = await enterIn(world, { text, fold: undefined });
    expect(outcome).toMatchObject({ kind: "entered", pieceCount: 1 });
    expect(world.keyboard.sent(seat)).toEqual([`${PASTE_START}${text}${PASTE_END}`, ENTER]);
  });

  test("a piece the box can show nothing of waits out the settle window before the entry goes on", async () => {
    const world = claudeWorld({ hasShellMode: true });

    const { outcome } = await enterIn(world, { text: "!", hiddenPrefix: "!" });

    expect(outcome).toMatchObject({ kind: "entered" });
    expect(world.clock.monotonicMs() - START_MS).toBeGreaterThanOrEqual(SETTLE_MS);
  });

  test("a leading ! the program takes as a mode switch is expected without it, and the entry still completes", async () => {
    const world = claudeWorld({ hasShellMode: true });

    const { outcome } = await enterIn(world, { text: "!echo hi", hiddenPrefix: "!" });

    expect(outcome).toMatchObject({ kind: "entered" });
    expect(world.turns).toEqual(["echo hi"]);
  });
});

describe("an entry that cannot go, or stops", () => {
  test("a box holding a draft gets no key at all, the hook never runs and the draft stays", async () => {
    const world = claudeWorld({ draft: "half a thought of my own" });

    const { outcome, marks } = await enterIn(world, { text: "from the phone" });

    expect(outcome).toMatchObject({ kind: "boxNotEmpty", enterPresses: 0, box: "half a thought of my own" });
    expect(world.keyboard.sent(seat)).toEqual([]);
    expect(marks).toEqual([]);
    expect(world.box()).toBe("half a thought of my own");
  });

  test("a piece the box shows as [Pasted text #1 +2 lines] is erased with DELs and answers notSeen", async () => {
    const world = claudeWorld({ foldNewlines: ONE_NEWLINE });
    const text = "first\nsecond\nthird";

    const { outcome, marks } = await enterIn(world, { text });

    expect(marks).toEqual([{ phase: "typing", sent: [] }]);
    expect(outcome).toMatchObject({ kind: "notSeen", enterPresses: 0, unseenPiece: 1, isErased: true });
    expect(world.seenBeforeKeys.at(-1)).toBe(`[Pasted text #1 +${PIECE_WITH_TWO_NEWLINES} lines]`);
    expect(world.keyboard.sent(seat).at(-1)).toBe(DEL.repeat(text.length));
    expect(world.box()).toBe("");
    expect(world.turns).toEqual([]);
  });

  test("a box that keeps the text after Enter answers notCleared without erasing, with Enter pressed once and never again", async () => {
    const world = claudeWorld({ isEnterIgnored: true });

    const { outcome } = await enterIn(world, { text: "hello" });

    expect(outcome).toMatchObject({ kind: "notCleared", enterPresses: 1, isErased: false });
    expect(enterPresses(world)).toBe(1);
    expect(world.keyboard.sent(seat).at(-1)).toBe(ENTER);
    expect(world.box()).toBe("hello");
    expect(world.turns).toEqual([]);
  });
});

describe("a dialog that takes focus", () => {
  test("a dialog that opens on Enter answers dialogAfterEnter: the message was not taken", async () => {
    const world: ClaudeWorld = claudeWorld({
      afterKeys: (keys: string): void => {
        if (keys === ENTER) {
          world.setView("dialog");
        }
      },
    });

    const { outcome } = await enterIn(world, { text: "hello" });

    expect(outcome).toMatchObject({ kind: "dialogAfterEnter", enterPresses: 1 });
  });
});

describe("an erase asked for alone", () => {
  test("an incomplete erase reports the retained draft; erasing its remainder clears the same box", async () => {
    const world = claudeWorld({ draft: "kept\nwords" });
    const erase = (text: string): ReturnType<typeof world.service.eraseInHeldTurn> =>
      settle(world.clock, world.service.eraseInHeldTurn(seat, text));
    expect(await erase("kept")).toBe("notErased");
    const remaining = "kept\nwords".slice(0, -"kept".length);
    expect(world.box()).toBe(remaining);
    expect(await erase(remaining)).toBe("erased");
    expect(world.box()).toBe("");
    expect(world.turns).toEqual([]);
  });
});

describe("an entry with no room, or no seat", () => {
  test("a text with a newline on a screen too small for any answers screenTooSmall with nothing typed", async () => {
    const world = claudeWorld();

    const { outcome } = await enterIn(world, {
      text: "two\nlines",
      fold: { maxChars: CLAUDE_RULE.maxChars, maxNewlines: 0 },
    });

    expect(outcome).toMatchObject({ kind: "screenTooSmall", enterPresses: 0 });
    expect(world.keyboard.sent(seat)).toEqual([]);
  });

  test("the seat going away mid-entry answers seatGone", async () => {
    const world = claudeWorld();
    world.keyboard.onKeys((): void => {
      world.keyboard.removeSeat(seat);
      world.screen.removeSeat(seat);
    });

    const { outcome } = await enterIn(world, { text: LONG_TEXT });

    expect(outcome).toMatchObject({ kind: "seatGone", screenHash: undefined });
  });
});
