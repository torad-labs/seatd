import { describe, expect, test } from "bun:test";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { renderScreenHash } from "@seatd/protocol/wire-refusals";
import { parseSeatId } from "#kernel/seat-id.ts";
import {
  type DraftWorld,
  type DraftWorldOptions,
  draftWorld,
  ENTER,
  HOST,
  idOf,
  pressOn,
  seat,
  seatNamed,
  settle,
  WAIT_MS,
} from "./_draft-submit-world.ts";
import { draftFailureOf } from "./draft-submit-verbs.handler.ts";

const CLOSING_EPISODE = parseSeatId("seat_7");
if (CLOSING_EPISODE === undefined) {
  throw new Error("expected valid episode id");
}

/** The connection every call here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

/*
 * `submitDraft` given the id of the draft a look reported, as a caller sees it, over the real service and machine, the
 * in-memory screen and keyboard, and a seat whose program is played by the world: each outcome's reply, and exactly
 * what the seat's terminal received, which is nothing or one Enter per call, never more.
 */

const DRAFT = "a draft someone left in the box";
const SLOW_MS = 300;

function hashNow(world: DraftWorld): string {
  const hash = world.screen.readHash(seat);
  if (!hash.ok) {
    throw new Error("the seat has no screen");
  }
  return renderScreenHash(hash.value);
}

async function pressed(options: DraftWorldOptions): Promise<{ world: DraftWorld; reply: VerbReply }> {
  const world = draftWorld(options);
  const reply = await pressOn(world, idOf(DRAFT));
  return { world, reply };
}

describe("a press on the draft the caller saw, in a drawn box with no dialog, is exactly one Enter", () => {
  test("the program takes it: submitted, one Enter, and the hash of the frame it ended on", async () => {
    const { world, reply } = await pressed({ box: DRAFT });
    expect(reply).toEqual({
      kind: "reply",
      result: { outcome: "submitted", enterPresses: 1, screenHash: hashNow(world) },
    });
    expect(world.received()).toEqual([ENTER]);
    expect(world.box()).toBe("");
  });

  test("a program slow to take it inside the wait is still submitted", async () => {
    const { world, reply } = await pressed({ box: DRAFT, onEnter: { kind: "takesAfter", ms: SLOW_MS } });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "submitted", enterPresses: 1 } });
    expect(world.received()).toEqual([ENTER]);
  });

  test("a program that leaves the box as it was is notCleared, and Enter is not pressed again", async () => {
    const { world, reply } = await pressed({ box: DRAFT, onEnter: { kind: "ignores" } });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "notCleared", enterPresses: 1 } });
    expect(world.received()).toEqual([ENTER]);
    expect(world.box()).toBe(DRAFT);
    world.clock.advance(WAIT_MS * 2);
    expect(world.received()).toEqual([ENTER]);
  });

  test("a program slower than the wait is notCleared, with the one Enter only", async () => {
    const { world, reply } = await pressed({ box: DRAFT, onEnter: { kind: "takesAfter", ms: WAIT_MS * 2 } });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "notCleared", enterPresses: 1 } });
    expect(world.received()).toEqual([ENTER]);
  });

  test("a dialog that opens on Enter is notCleared at once, and nothing more reaches the dialog", async () => {
    const { world, reply } = await pressed({ box: DRAFT, onEnter: { kind: "opensDialog" } });
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "notCleared", enterPresses: 1 } });
    expect(world.received()).toEqual([ENTER]);
  });

  test("a program that ends on the Enter, as /exit ends it, is seatEnded with the Enter counted, not an unknown seat", async () => {
    const world = draftWorld({ box: "/exit", onEnter: { kind: "exits" } });
    const before = hashNow(world);
    const reply = await pressOn(world, idOf("/exit"));
    expect(reply).toEqual({
      kind: "reply",
      result: { outcome: "seatEnded", enterPresses: 1, screenHash: before },
    });
  });

  test("each call with a matching id is one more Enter, which is why a caller looks again after notCleared", async () => {
    const { world } = await pressed({ box: DRAFT, onEnter: { kind: "ignores" } });
    const again = await pressOn(world, idOf(DRAFT));
    expect(again).toMatchObject({ kind: "reply", result: { outcome: "notCleared", enterPresses: 1 } });
    expect(world.received()).toEqual([ENTER, ENTER]);
  });
});

describe("refusals, each with nothing sent", () => {
  test("a seat with no screen is the unknown-seat refusal", async () => {
    const world = draftWorld({ box: DRAFT });
    const reply = await pressOn(world, idOf(DRAFT), seatNamed("ghost"));
    expect(reply).toEqual({
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: "no screen for seat: ghost" },
    });
    expect(world.received()).toEqual([]);
  });

  test("a shell seat is refused: Enter would execute its command line", async () => {
    const world = draftWorld({ box: "rm -rf build", shellSeats: [seat] });
    const reply = await pressOn(world, idOf("rm -rf build"));
    expect(reply).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    expect(JSON.stringify(reply)).toContain("login shell");
    expect(world.received()).toEqual([]);
  });

  test("a pipe seat is refused: it has no screen and its input is its caller's", async () => {
    const { world, reply } = await pressed({ box: DRAFT, pipeSeats: [seat] });
    expect(reply).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    expect(JSON.stringify(reply)).toContain("pipe seat");
    expect(world.received()).toEqual([]);
  });

  test("a program whose profile names no input box is refused: seatd cannot read where its input is", async () => {
    const { world, reply } = await pressed({ box: DRAFT, hasInputBox: false });
    expect(reply).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    expect(JSON.stringify(reply)).toContain("cannot read this program's input box");
    expect(JSON.stringify(reply)).toContain("nothing was typed");
    expect(world.received()).toEqual([]);
  });

  test("a closing seat is BACKEND_DENIED with seat-closing and says nothing was typed", () => {
    expect(draftFailureOf({ kind: "seatClosing", seat, episode: CLOSING_EPISODE }, seat)).toEqual({
      code: "BACKEND_DENIED",
      reason: `seat-closing: seat ${seat} recorded its Done for seat_7 and its run is ending; start or resume it to send more; nothing was typed`,
    });
  });

  test("a name that is no seat name is refused before anything is read", async () => {
    const world = draftWorld({ box: DRAFT });
    const reply = await settle(
      world.clock,
      world.verbs.submitDraft.run({
        connectionLost: KEPT_CONNECTION,
        principal: HOST,
        args: { seat: "Not A Seat", draft: idOf(DRAFT) },
      }),
    );
    expect(reply).toMatchObject({ kind: "refused" });
    expect(world.received()).toEqual([]);
  });
});

describe("a seat whose terminal takes no Enter", () => {
  test("is BACKEND_DENIED with the reason, not an unknown seat, and the box is untouched", async () => {
    const world = draftWorld({ box: DRAFT });
    world.keyboard.refuseInput(seat, { reason: "holderLost" });
    const reply = await pressOn(world, idOf(DRAFT));
    expect(reply).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    expect(JSON.stringify(reply)).toContain("holderLost");
    expect(JSON.stringify(reply)).not.toContain("nothing was");
    expect(world.received()).toEqual([]);
    expect(world.box()).toBe(DRAFT);
  });
});

describe("the seat's input turn", () => {
  test("a press reads the box only once the writer before it is done, so it sees what that writer left", async () => {
    const world = draftWorld({ box: DRAFT });
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const earlier = world.gate.exclusive(seat, () => held);
    const pending = world.verbs.submitDraft.run({
      connectionLost: KEPT_CONNECTION,
      principal: HOST,
      args: { seat, draft: idOf(DRAFT) },
    });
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
    const pending = world.verbs.submitDraft.run({
      connectionLost: KEPT_CONNECTION,
      principal: HOST,
      args: { seat, draft: idOf(DRAFT) },
    });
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
