import { describe, expect, test } from "bun:test";
import { ENTER, PASTE_START, seat } from "./_submit-world.ts";
import { enterIn, LONG_TEXT, pastedPieces } from "./_turn-entry-enter.ts";
import { type ClaudeWorld, claudeWorld } from "./_turn-entry-world.ts";

const SECOND_PIECE = 2;

/* The hooks a caller stores its marks in before something reaches the seat (35-durable-turn-inbox.md section 4). */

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
    expect(paused.outcome).toMatchObject({ kind: "paused", pause: "dialog", typedPieces: SECOND_PIECE });
    expect(sentWhenPaused).toHaveLength(SECOND_PIECE);
    expect(sentWhenPaused).not.toContain(ENTER);
    world.setView("clear");

    const resumed = await enterIn(world, { text: LONG_TEXT, resumeAt: paused.outcome.typedPieces ?? 0 });

    expect(paused.marks).toEqual([{ phase: "typing", sent: [] }]);
    expect(resumed.outcome).toMatchObject({ kind: "entered", enterPresses: 1 });
    const sent = world.keyboard.sent(seat);
    expect(resumed.marks).toEqual([
      { phase: "typing", sent: sentWhenPaused },
      { phase: "enter", sent: sent.slice(0, -1) },
    ]);
    expect(pastedPieces(sent).join("")).toBe(LONG_TEXT);
    expect(sent.at(-1)).toBe(ENTER);
    expect(world.turns).toEqual([LONG_TEXT]);
  });
});
