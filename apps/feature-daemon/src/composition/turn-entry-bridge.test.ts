import { describe, expect, test } from "bun:test";
import { type BridgeWorld, bridgeWorld, enterText, typedPiecesOf } from "./_turn-bridge-world.ts";

// The terminal adapter over a real seat service and screen, with a program in the seat's terminal that behaves like
// Claude Code's prompt box (_claude-box-program.ts). Each test types nothing but what the adapter decides to.

const LINE_COUNT = 30;
const LINE_WIDTH = 99;
const FOLD_CHARS = 800;
const FOLD_NEWLINES = 2;
const ALPHABET_SIZE = 26;
const FIRST_LETTER = 97;
const STRIDE = 7;
const OFFSET = 3;

function lineOf(index: number): string {
  const label = `line ${index + 1} `;
  const filler = Array.from({ length: LINE_WIDTH - label.length }, (_, at) =>
    String.fromCharCode(FIRST_LETTER + ((index * STRIDE + at * at + OFFSET) % ALPHABET_SIZE)),
  );
  return `${label}${filler.join("")}`;
}

/** A 3,000-character message of 30 lines. */
const LONG_TEXT = Array.from({ length: LINE_COUNT }, (_, index) => lineOf(index)).join("\n");

function pasted(world: BridgeWorld): string[] {
  const start = "\u001b[200~";
  const end = "\u001b[201~";
  return world.program
    .received()
    .filter((keys) => keys.startsWith(start))
    .map((keys) => keys.slice(start.length, -end.length));
}

describe("an empty box takes a whole message", () => {
  test("a 3,000-character, 30-line message goes in as pastes under the fold rule and answers entered", async () => {
    const world = await bridgeWorld();

    const answer = await enterText(world, LONG_TEXT);

    expect(answer).toEqual({ kind: "entered", isSeatIdle: true });
    const pieces = pasted(world);
    expect(pieces.join("")).toBe(LONG_TEXT);
    expect(pieces.every((piece) => piece.length <= FOLD_CHARS)).toBe(true);
    expect(pieces.every((piece) => piece.split("\n").length - 1 <= FOLD_NEWLINES)).toBe(true);
    expect(world.program.turns()).toEqual([LONG_TEXT]);
    expect(world.program.received().filter((keys) => keys === "\r")).toHaveLength(1);
  });

  test("a named session, whose box scrolls under a top rule that ends in its name, takes the message whole", async () => {
    const world = await bridgeWorld({ sessionName: "eli-midday" });

    const answer = await enterText(world, LONG_TEXT);

    expect(answer).toEqual({ kind: "entered", isSeatIdle: true });
    expect(world.program.turns()).toEqual([LONG_TEXT]);
  });

  test("calls the hook once, before the first piece", async () => {
    const world = await bridgeWorld();
    let before = -1;

    await world.drive(
      world.entry.enter(world.seat, {
        text: "hello",
        resumeAt: 0,
        signal: new AbortController().signal,
        onTyping: (): void => {
          before = world.program.received().length;
        },
        onEnter: (): void => undefined,
      }),
    );

    expect(before).toBe(0);
  });
});

describe("what holds a message, with nothing typed", () => {
  test("a draft in the box answers held draft-in-box with the draft, and leaves it", async () => {
    const world = await bridgeWorld();
    world.program.setBox("half a thought");

    const answer = await enterText(world, "from the phone");

    expect(answer).toEqual({ kind: "held", reason: "draft-in-box", box: "half a thought" });
    expect(world.program.received()).toEqual([]);
    expect(world.program.box()).toBe("half a thought");
  });

  test("a numbered-choice dialog answers held question-open, and not a key goes into it", async () => {
    const world = await bridgeWorld();
    world.program.showDialog(true);

    const answer = await enterText(world, "hello");

    expect(answer).toMatchObject({ kind: "held", reason: "question-open" });
    expect(world.program.received()).toEqual([]);
    expect(world.program.keysIntoDialog()).toBe(0);
  });

  test("a frame without the box answers held program-starting, and box-not-shown once a box had been seen", async () => {
    const world = await bridgeWorld();
    world.program.setStarting(true);
    const starting = await enterText(world, "hello");

    world.program.setStarting(false);
    await world.drive(world.entry.look(world.seat));
    world.program.setStarting(true);
    const hidden = await enterText(world, "hello");

    expect(starting).toMatchObject({ kind: "held", reason: "program-starting" });
    expect(hidden).toMatchObject({ kind: "held", reason: "box-not-shown" });
    expect(world.program.received()).toEqual([]);
  });

  test("a profile with no input box refuses no-input-box", async () => {
    const world = await bridgeWorld({ hasInputBox: false });

    const answer = await enterText(world, "hello");

    expect(answer).toEqual({ kind: "refused", reason: "no-input-box" });
  });

  test("a message ending in a backslash is refused trailing-backslash before anything is typed", async () => {
    const world = await bridgeWorld();

    const answer = await enterText(world, "a line that ends with a slash\\");

    expect(answer).toMatchObject({ kind: "refused", reason: "trailing-backslash" });
    expect(world.program.received()).toEqual([]);
  });
});

describe("entry past a dialog, a mode prefix and a failed Enter", () => {
  test("a leading ! the program takes as a mode switch is expected without it", async () => {
    const world = await bridgeWorld();
    world.program.enableShellMode();

    const answer = await enterText(world, "!echo hi");

    expect(answer).toMatchObject({ kind: "entered" });
    expect(world.program.turns()).toEqual(["!echo hi"]);
  });

  test("a dialog that opens on Enter answers heldAfterEnter, with Enter pressed once", async () => {
    const world = await bridgeWorld();
    world.program.openDialogOnNextEnter();

    const answer = await enterText(world, "hello");

    expect(answer).toEqual({ kind: "heldAfterEnter", reason: "question-open" });
    expect(world.program.received().filter((keys) => keys === "\r")).toHaveLength(1);
    expect(world.program.turns()).toEqual([]);
  });

  test("seatWasIdle is false when the screen shows the program working", async () => {
    const world = await bridgeWorld();
    world.program.setWorking(true);

    const answer = await enterText(world, "hello");

    expect(answer).toEqual({ kind: "entered", isSeatIdle: false });
    expect(world.program.queued()).toEqual(["hello"]);
  });
});

test("a refusal as typing resumes does not claim the earlier pieces were never typed", async () => {
  const world = await bridgeWorld();
  world.program.afterInput((): void => world.program.showDialog(true));
  const paused = await enterText(world, LONG_TEXT);
  expect(typedPiecesOf(paused)).toBeGreaterThan(0);
  const prefix = world.program.box();
  world.program.showDialog(false);
  world.features.launcher.processes.at(-1)?.refuseInput("holderUnreachable");
  const resumed = await enterText(world, LONG_TEXT, typedPiecesOf(paused));
  expect(resumed).toMatchObject({ kind: "uncertain", reason: "terminal-input-refused" });
  expect(world.program.box()).toBe(prefix);
  expect(world.program.turns()).toEqual([]);
});

describe("a dialog that takes focus in the middle of an entry", () => {
  test("stops the typing with nothing sent into it, and the same message resumes at its next piece once it closes", async () => {
    const world = await bridgeWorld();
    let pastesSeen = 0;
    world.program.afterInput((keys: string): void => {
      if (keys.startsWith("\u001b[200~")) {
        pastesSeen += 1;
      }
      if (pastesSeen === 2 && !world.program.keysIntoDialog()) {
        world.program.showDialog(true);
      }
    });

    const paused = await enterText(world, LONG_TEXT);
    const sentWhenPaused = world.program.received().length;
    world.program.showDialog(false);
    const resumed = await enterText(world, LONG_TEXT, typedPiecesOf(paused));

    expect(paused).toEqual({ kind: "held", reason: "question-open", typedPieces: 2 });
    expect(world.program.keysIntoDialog()).toBe(0);
    expect(resumed).toEqual({ kind: "entered", isSeatIdle: true });
    expect(world.program.received().length).toBeGreaterThan(sentWhenPaused);
    expect(world.program.turns()).toEqual([LONG_TEXT]);
  });

  test("cancelling the paused message erases what seatd typed of it, and nothing else", async () => {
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
    const paused = await enterText(world, LONG_TEXT);
    world.program.showDialog(false);

    const erased = await world.drive(
      world.entry.erase(world.seat, LONG_TEXT, { typedPieces: typedPiecesOf(paused) }),
    );

    expect(erased).toEqual({ kind: "erased" });
    expect(world.program.box()).toBe("");
    expect(world.program.turns()).toEqual([]);
  });
});

describe("look, erase and interrupt", () => {
  test("look reads the box, and the activity from the screen", async () => {
    const world = await bridgeWorld();
    world.program.setBox("a draft");
    world.program.setWorking(true);

    const seen = await world.drive(world.entry.look(world.seat));

    expect(seen).toEqual({
      kind: "seen",
      box: { kind: "text", text: "a draft", isPartial: false },
      activity: "working",
    });
  });

  test("interrupt sends one Escape while the screen shows the program working, and nothing while idle or behind a dialog", async () => {
    const world = await bridgeWorld();
    const idle = await world.drive(world.entry.interrupt(world.seat));
    world.program.setWorking(true);
    const sent = await world.drive(world.entry.interrupt(world.seat));
    world.program.setWorking(true);
    world.program.showDialog(true);
    const asking = await world.drive(world.entry.interrupt(world.seat));

    expect(idle).toEqual({ kind: "refused", reason: "not-working" });
    expect(sent).toEqual({ kind: "sent" });
    expect(asking).toEqual({ kind: "refused", reason: "question-open" });
    expect(world.program.escapes()).toBe(1);
  });

  test("erase empties a box that holds exactly the text, and leaves one that holds more", async () => {
    const world = await bridgeWorld();
    world.program.setBox("it came back");
    const erased = await world.drive(world.entry.erase(world.seat, "it came back"));
    world.program.setBox("it came back\nand my own words");
    const kept = await world.drive(world.entry.erase(world.seat, "it came back"));

    expect(erased).toEqual({ kind: "erased" });
    expect(kept).toMatchObject({ kind: "notErased" });
    expect(world.program.box()).toBe("it came back\nand my own words");
  });
});
