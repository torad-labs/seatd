import { describe, expect, test } from "bun:test";
import { ENTER, PASTE_START, seat } from "./_submit-world.ts";
import { enterIn, LONG_TEXT, pastedPieces } from "./_turn-entry-enter.ts";
import { type ClaudeWorld, claudeWorld } from "./_turn-entry-world.ts";

const ONE_NEWLINE = 1;
const SECOND_PIECE = 2;

/* The hooks a caller stores its marks in before something reaches the seat (35-durable-turn-inbox.md section 4). */

describe("the typing mark", () => {
  test("the typing hook runs once, before the first byte of the entry", async () => {
    const world = claudeWorld();

    const { typingStarts, sentAtTyping } = await enterIn(world, { text: LONG_TEXT });

    expect(typingStarts).toBe(1);
    expect(sentAtTyping).toEqual([]);
  });

  test("a box holding a draft runs neither hook", async () => {
    const world = claudeWorld({ draft: "half a thought of my own" });

    const { typingStarts, enterStarts } = await enterIn(world, { text: "from the phone" });

    expect(typingStarts).toBe(0);
    expect(enterStarts).toBe(0);
  });
});

describe("the Enter mark", () => {
  test("the Enter hook runs once, after every piece went and before the one Enter", async () => {
    const world = claudeWorld();

    const { outcome, enterStarts, sentAtEnter } = await enterIn(world, { text: LONG_TEXT });

    expect(outcome).toMatchObject({ kind: "entered", enterPresses: 1 });
    expect(enterStarts).toBe(1);
    expect(pastedPieces(sentAtEnter ?? []).join("")).toBe(LONG_TEXT);
    expect(sentAtEnter).not.toContain(ENTER);
    expect(world.keyboard.sent(seat).slice((sentAtEnter ?? []).length)).toEqual([ENTER]);
  });

  test("an entry whose piece was never seen erases it without ever announcing Enter", async () => {
    const world = claudeWorld({ foldNewlines: ONE_NEWLINE });

    const { outcome, typingStarts, enterStarts } = await enterIn(world, { text: "first\nsecond\nthird" });

    expect(outcome).toMatchObject({ kind: "notSeen", enterPresses: 0 });
    expect(typingStarts).toBe(1);
    expect(enterStarts).toBe(0);
  });
});

describe("a resumed attempt", () => {
  test("a resumed attempt runs the typing hook again, before its own first byte, after the pieces already typed", async () => {
    let pastesSeen = 0;
    const world: ClaudeWorld = claudeWorld({
      afterKeys: (keys: string): void => {
        if (keys.startsWith(PASTE_START)) {
          pastesSeen += 1;
        }
        if (pastesSeen === SECOND_PIECE) {
          world.setView("dialog");
        }
      },
    });
    const paused = await enterIn(world, { text: LONG_TEXT });
    const sentWhenPaused = [...world.keyboard.sent(seat)];
    world.setView("clear");

    const resumed = await enterIn(world, { text: LONG_TEXT, resumeAt: paused.outcome.typedPieces ?? 0 });

    expect(paused.outcome.typedPieces).toBe(SECOND_PIECE);
    expect(paused.enterStarts).toBe(0);
    expect(resumed.typingStarts).toBe(1);
    expect(resumed.sentAtTyping).toEqual(sentWhenPaused);
    expect(resumed.enterStarts).toBe(1);
  });
});
