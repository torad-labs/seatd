import { describe, expect, test } from "bun:test";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { renderScreenHash } from "@seatd/protocol/wire-refusals";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  type DraftWorld,
  type DraftWorldOptions,
  draftWorld,
  ENTER,
  seat,
  seatNamed,
  settle,
  WAIT_MS,
} from "./_draft-submit-world.ts";
import { INPUT_UNAVAILABLE } from "./input-line.policy.ts";

/*
 * `submitDraft` as a caller sees it, over the real service and machine, the in-memory screen and keyboard, and a
 * seat whose program is played by the world: each outcome's reply, and exactly what the seat's terminal received,
 * which is nothing or one Enter, never more.
 */

const HOST = { kind: "host" } as const;
const DRAFT = "a draft someone left in the box";
const SLOW_MS = 300;

function submitDraftIn(world: DraftWorld, target: SeatName = seat): Promise<VerbReply> {
  return settle(world.clock, world.verbs.submitDraft.run({ principal: HOST, args: { seat: target } }));
}

function hashNow(world: DraftWorld): string {
  const hash = world.screen.readHash(seat);
  if (!hash.ok) {
    throw new Error("the seat has no screen");
  }
  return renderScreenHash(hash.value);
}

async function submitted(options: DraftWorldOptions): Promise<{ world: DraftWorld; reply: VerbReply }> {
  const world = draftWorld(options);
  const reply = await submitDraftIn(world);
  return { world, reply };
}

describe("a draft in a drawn box with no dialog gets exactly one Enter", () => {
  test("the program takes it: submitted, one Enter, and the hash of the frame it ended on", async () => {
    const { world, reply } = await submitted({ box: DRAFT });
    expect(reply).toEqual({
      kind: "reply",
      result: { outcome: "submitted", enterPresses: 1, screenHash: hashNow(world) },
    });
    expect(world.received()).toEqual([ENTER]);
    expect(world.box()).toBe("");
  });

  test("a program slow to take it inside the wait is still submitted", async () => {
    const { world, reply } = await submitted({ box: DRAFT, onEnter: { kind: "takesAfter", ms: SLOW_MS } });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "submitted", enterPresses: 1 } });
    expect(world.received()).toEqual([ENTER]);
  });

  test("a program that leaves the box as it was is notCleared, and Enter is not pressed again", async () => {
    const { world, reply } = await submitted({ box: DRAFT, onEnter: { kind: "ignores" } });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "notCleared", enterPresses: 1 } });
    expect(world.received()).toEqual([ENTER]);
    expect(world.box()).toBe(DRAFT);
    world.clock.advance(WAIT_MS * 2);
    expect(world.received()).toEqual([ENTER]);
  });

  test("a program slower than the wait is notCleared, with the one Enter only", async () => {
    const { world, reply } = await submitted({
      box: DRAFT,
      onEnter: { kind: "takesAfter", ms: WAIT_MS * 2 },
    });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "notCleared", enterPresses: 1 } });
    expect(world.received()).toEqual([ENTER]);
  });

  test("a dialog that opens on Enter is notCleared at once, and nothing more reaches the dialog", async () => {
    const { world, reply } = await submitted({ box: DRAFT, onEnter: { kind: "opensDialog" } });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "notCleared", enterPresses: 1 } });
    expect(world.received()).toEqual([ENTER]);
  });
});

describe("no key is sent when the frame does not show a draft that can go", () => {
  test("an empty box is noDraft", async () => {
    const { world, reply } = await submitted({ box: "" });
    expect(reply).toEqual({
      kind: "reply",
      result: { outcome: "noDraft", enterPresses: 0, screenHash: hashNow(world) },
    });
    expect(world.received()).toEqual([]);
  });

  test("a dialog with focus is dialog, even with the draft behind it: Enter would answer the dialog", async () => {
    const { world, reply } = await submitted({ box: DRAFT, view: "dialog" });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "dialog", enterPresses: 0 } });
    expect(world.received()).toEqual([]);
    expect(world.box()).toBe(DRAFT);
  });

  test("no box drawn is inputHidden", async () => {
    const { world, reply } = await submitted({ box: DRAFT, view: "boxHidden" });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "inputHidden", enterPresses: 0 } });
    expect(world.received()).toEqual([]);
  });

  test("a box drawn whose text cannot be read is inputHidden", async () => {
    const { world, reply } = await submitted({ box: INPUT_UNAVAILABLE });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "inputHidden", enterPresses: 0 } });
    expect(world.received()).toEqual([]);
  });
});

describe("refusals, each with nothing sent", () => {
  test("a seat with no screen is the unknown-seat refusal", async () => {
    const world = draftWorld({ box: DRAFT });
    const reply = await submitDraftIn(world, seatNamed("ghost"));
    expect(reply).toEqual({
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: "no screen for seat: ghost" },
    });
    expect(world.received()).toEqual([]);
  });

  test("a seat that goes away after Enter is the unknown-seat refusal", async () => {
    const { reply } = await submitted({ box: DRAFT, onEnter: { kind: "exits" } });
    expect(reply).toMatchObject({ kind: "refused", failure: { code: "UNKNOWN_SEAT" } });
  });

  test("a shell seat is refused: Enter would execute its command line", async () => {
    const { world, reply } = await submitted({ box: "rm -rf build", shellSeats: [seat] });
    expect(reply).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    expect(JSON.stringify(reply)).toContain("login shell");
    expect(world.received()).toEqual([]);
  });

  test("a pipe seat is refused: it has no screen and its input is its caller's", async () => {
    const { world, reply } = await submitted({ box: DRAFT, pipeSeats: [seat] });
    expect(reply).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    expect(JSON.stringify(reply)).toContain("pipe seat");
    expect(world.received()).toEqual([]);
  });

  test("a program whose profile names no input box is refused: seatd cannot read where its input is", async () => {
    const { world, reply } = await submitted({ box: DRAFT, hasInputBox: false });
    expect(reply).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    expect(JSON.stringify(reply)).toContain("cannot read this program's input box");
    expect(JSON.stringify(reply)).toContain("nothing was typed");
    expect(world.received()).toEqual([]);
  });

  test("a name that is no seat name is refused before anything is read", async () => {
    const world = draftWorld({ box: DRAFT });
    const reply = await settle(
      world.clock,
      world.verbs.submitDraft.run({ principal: HOST, args: { seat: "Not A Seat" } }),
    );
    expect(reply).toMatchObject({ kind: "refused" });
    expect(world.received()).toEqual([]);
  });
});

describe("the seat's input turn", () => {
  test("the draft submit reads the box only once the writer before it is done, so it sees what that writer left", async () => {
    const world = draftWorld({ box: DRAFT });
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const earlier = world.gate.exclusive(seat, () => held);
    const pending = world.verbs.submitDraft.run({ principal: HOST, args: { seat } });
    await Promise.resolve();
    expect(world.received()).toEqual([]);
    world.setBox("");
    release();
    await earlier;
    const reply = await settle(world.clock, pending);
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "noDraft", enterPresses: 0 } });
    expect(world.received()).toEqual([]);
  });

  test("a writer that asks after it starts lands only once it has ended", async () => {
    const world = draftWorld({ box: DRAFT, onEnter: { kind: "takesAfter", ms: SLOW_MS } });
    const pending = world.verbs.submitDraft.run({ principal: HOST, args: { seat } });
    const later = world.gate.exclusive(seat, () => {
      world.keyboard.sendBytes(seat, new TextEncoder().encode("x"));
      return Promise.resolve();
    });
    const reply = await settle(world.clock, pending);
    await later;
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "submitted" } });
    expect(world.received()).toEqual([ENTER, "x"]);
  });
});
