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
  test("a message goes in as pastes under the fold rule and one Enter, under a named top rule and past a mode prefix alike", async () => {
    for (const [label, options, text] of [
      ["a 3,000-character, 30-line message", {}, LONG_TEXT],
      [
        "a named session, whose box scrolls under a rule that ends in its name",
        { sessionName: "eli-midday" },
        LONG_TEXT,
      ],
      ["a leading ! the box does not show", {}, "!echo hi"],
    ] as const) {
      const world = await bridgeWorld(options);
      world.program.enableShellMode();
      let sentAtTyping: number | undefined;
      const answer = await world.drive(
        world.entry.enter(world.seat, {
          text,
          resumeAt: 0,
          signal: new AbortController().signal,
          onTyping: (): void => {
            sentAtTyping = world.program.received().length;
          },
          onEnter: (): void => undefined,
        }),
      );

      expect(sentAtTyping, label).toBe(0);
      expect(answer, label).toEqual({ kind: "entered", isSeatIdle: true });
      const pieces = pasted(world);
      expect(pieces.join(""), label).toBe(text);
      expect(Math.max(...pieces.map((piece) => piece.length)), label).toBeLessThanOrEqual(FOLD_CHARS);
      expect(Math.max(...pieces.map((piece) => piece.split("\n").length - 1)), label).toBeLessThanOrEqual(
        FOLD_NEWLINES,
      );
      expect(world.program.turns(), label).toEqual([text]);
      expect(
        world.program.received().filter((keys) => keys === "\r"),
        label,
      ).toHaveLength(1);
    }
  });
});

describe("what holds a message, with nothing typed", () => {
  test("a held draft stays in the box and remains visible when the seat starts working", async () => {
    const world = await bridgeWorld();
    world.program.setBox("half a thought");

    const answer = await enterText(world, "from the phone");

    expect(answer).toEqual({ kind: "held", reason: "draft-in-box", box: "half a thought" });
    expect(world.program.received()).toEqual([]);
    expect(world.program.box()).toBe("half a thought");
    world.program.setWorking(true);

    const seen = await world.drive(world.entry.look(world.seat));

    expect(seen).toEqual({
      kind: "seen",
      box: { kind: "text", text: "half a thought", isPartial: false },
      activity: "working",
    });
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

  test("unsupported profiles and unsafe line endings are refused before the first key", async () => {
    for (const [options, text, answer] of [
      [{ hasInputBox: false }, "hello", { kind: "refused", reason: "no-input-box" }],
      [
        {},
        "a line that ends with a slash\\",
        {
          kind: "refused",
          reason: "trailing-backslash",
          detail: "a message ending in \\ would make Enter add a line break, not send it",
        },
      ],
    ] as const) {
      const world = await bridgeWorld(options);
      expect(await enterText(world, text), answer.reason).toEqual(answer);
      expect(world.program.received(), answer.reason).toEqual([]);
    }
  });
});

describe("entry past a dialog", () => {
  test("an open dialog blocks all keys, but one opening on Enter holds the message after submission", async () => {
    const world = await bridgeWorld();
    world.program.showDialog(true);

    const blocked = await enterText(world, "hello");

    expect(blocked).toMatchObject({ kind: "held", reason: "question-open" });
    expect(world.program.received()).toEqual([]);
    expect(world.program.keysIntoDialog()).toBe(0);
    world.program.showDialog(false);
    world.program.openDialogOnNextEnter();

    const answer = await enterText(world, "hello");

    expect(answer).toEqual({ kind: "heldAfterEnter", reason: "question-open" });
    expect(world.program.received().filter((keys) => keys === "\r")).toHaveLength(1);
    expect(world.program.turns()).toEqual([]);
  });
});

test("a terminal out of reach as typing resumes holds the message with its earlier pieces, and it goes once back", async () => {
  const world = await bridgeWorld();
  let isInterrupting = true;
  world.program.afterInput((): void => world.program.showDialog(isInterrupting));
  const paused = await enterText(world, LONG_TEXT);
  expect(typedPiecesOf(paused)).toBeGreaterThan(0);
  const prefix = world.program.box();
  isInterrupting = false;
  world.program.showDialog(false);
  const terminal = world.features.launcher.processes.at(-1);
  terminal?.refuseInput("holderUnreachable");
  const held = await enterText(world, LONG_TEXT, typedPiecesOf(paused));
  expect(held).toMatchObject({
    kind: "held",
    reason: "terminal-unreachable",
    typedPieces: typedPiecesOf(paused),
  });
  expect(world.program.box()).toBe(prefix);
  expect(world.program.turns()).toEqual([]);
  terminal?.refuseInput(undefined);
  expect(await enterText(world, LONG_TEXT, typedPiecesOf(held))).toMatchObject({ kind: "entered" });
  expect(world.program.turns()).toEqual([LONG_TEXT]);
});

test("a dialog freezes the same prefix across retries; only a resumed turn submits, cancellation erases", async () => {
  for (const action of ["resume", "cancel"] as const) {
    const world = await bridgeWorld();
    let pastesSeen = 0;
    world.program.afterInput((keys: string): void => {
      if (keys.startsWith("\u001b[200~")) {
        pastesSeen += 1;
        if (pastesSeen === 2) {
          world.program.showDialog(true);
        }
      }
    });
    const paused = await enterText(world, LONG_TEXT);
    expect(paused, action).toEqual({ kind: "held", reason: "question-open", typedPieces: 2 });
    const count = typedPiecesOf(paused);
    const received = [...world.program.received()];
    expect(await enterText(world, LONG_TEXT, count), action).toEqual(paused);
    expect(world.program.received(), action).toEqual(received);
    world.program.showDialog(false);
    let answer: unknown;
    if (action === "resume") {
      answer = await enterText(world, LONG_TEXT, count);
    } else {
      answer = await world.drive(world.entry.erase(world.seat, LONG_TEXT, { typedPieces: count }));
    }
    const expected = {
      resume: { answer: { kind: "entered", isSeatIdle: true }, turns: [LONG_TEXT] },
      cancel: { answer: { kind: "erased" }, turns: [] },
    };
    expect({ answer, turns: world.program.turns() }, action).toEqual(expected[action]);
    expect(world.program.keysIntoDialog(), action).toBe(0);
    expect(world.program.received().length, action).toBeGreaterThan(received.length);
    expect(world.program.box(), action).toBe("");
  }
});

describe("erase and interrupt", () => {
  test("only working seats queue the turn and accept one interrupt, never behind a dialog", async () => {
    const world = await bridgeWorld();
    const idle = await world.drive(world.entry.interrupt(world.seat));
    world.program.setWorking(true);
    expect(await enterText(world, "hello")).toEqual({ kind: "entered", isSeatIdle: false });
    expect(world.program.queued()).toEqual(["hello"]);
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
