import { describe, expect, test } from "bun:test";
import { bridgeWorld, enterText, typedPiecesOf } from "./_turn-bridge-world.ts";

// The marks a caller stores before something reaches the seat, over the terminal adapter and a program that behaves
// like Claude Code's prompt box. The caller, not the adapter, keeps what an interrupted entry left in the box.

/** Seven lines, cut into several pieces under the box's fold rule. */
const TEXT = ["one", "two", "three", "four", "five", "six", "seven"].join("\n");

describe("the marks a caller stores before something reaches the seat (35-durable-turn-inbox.md section 4)", () => {
  test("calls the Enter hook once, when every piece is in and before the one Enter", async () => {
    const world = await bridgeWorld();
    let atEnter: readonly string[] | undefined;
    let enterHooks = 0;

    await world.drive(
      world.entry.enter(world.seat, {
        text: TEXT,
        resumeAt: 0,
        signal: new AbortController().signal,
        onTyping: (): void => undefined,
        onEnter: (): void => {
          enterHooks += 1;
          atEnter = [...world.program.received()];
        },
      }),
    );

    expect(enterHooks).toBe(1);
    expect(atEnter).not.toContain("\r");
    expect(world.program.received().slice((atEnter ?? []).length)).toEqual(["\r"]);
    expect(world.program.turns()).toEqual([TEXT]);
  });

  test("a resumed entry met by a dialog before it types still says how many pieces the box holds", async () => {
    const world = await bridgeWorld();
    let pastesSeen = 0;
    world.program.afterInput((keys: string): void => {
      if (keys.startsWith("\u001b[200~")) {
        pastesSeen += 1;
      }
      if (pastesSeen === 2) {
        world.program.showDialog(true);
        pastesSeen += 1;
      }
    });
    const paused = await enterText(world, TEXT);

    const stillAsking = await enterText(world, TEXT, typedPiecesOf(paused));

    expect(stillAsking).toEqual({ kind: "held", reason: "question-open", typedPieces: 2 });
  });
});
