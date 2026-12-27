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
  lookAt,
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
  test("one Enter submits only if the box clears inside the wait, never by pressing into a dialog", async () => {
    for (const [label, onEnter, outcome, box] of [
      ["immediate", { kind: "takes" }, "submitted", ""],
      ["inside wait", { kind: "takesAfter", ms: SLOW_MS }, "submitted", ""],
      ["past wait", { kind: "takesAfter", ms: WAIT_MS * 2 }, "notCleared", DRAFT],
      ["opens dialog", { kind: "opensDialog" }, "notCleared", DRAFT],
    ] as const) {
      const { world, reply } = await pressed({ box: DRAFT, onEnter });
      expect(reply, label).toEqual({
        kind: "reply",
        result: { outcome, enterPresses: 1, screenHash: hashNow(world) },
      });
      expect(world.received(), label).toEqual([ENTER]);
      expect(world.box(), label).toBe(box);
    }
  });

  test("each call with a matching id is one more Enter, which is why a caller looks again after notCleared", async () => {
    const { world, reply } = await pressed({ box: DRAFT, onEnter: { kind: "ignores" } });
    world.clock.advance(WAIT_MS * 2);
    expect(world.received()).toEqual([ENTER]);
    const again = await pressOn(world, idOf(DRAFT));
    expect(again).toMatchObject({ kind: "reply", result: { outcome: "notCleared", enterPresses: 1 } });
    expect(again).toEqual(reply);
    expect(world.received()).toEqual([ENTER, ENTER]);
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
});

describe("refusals, each with nothing sent", () => {
  test("look and press both name a missing screen, and no press is made on what is no seat name", async () => {
    const world = draftWorld({ box: DRAFT });
    const missing = seatNamed("ghost");
    const failure = {
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: "no screen for seat: ghost" },
    } as const;
    expect(await lookAt(world, missing)).toEqual(failure);
    expect(await pressOn(world, idOf(DRAFT), missing)).toEqual(failure);
    const nameless = world.verbs.submitDraft.run({
      connectionLost: KEPT_CONNECTION,
      principal: HOST,
      args: { seat: "Not A Seat", draft: idOf(DRAFT) },
    });
    expect(await settle(world.clock, nameless)).toMatchObject({ kind: "refused" });
    expect(world.received()).toEqual([]);
  });

  test("look and press refuse the same unsupported input surfaces without typing", async () => {
    for (const [options, reason] of [
      [{ box: "rm -rf build", shellSeats: [seat] }, "login shell"],
      [{ box: DRAFT, pipeSeats: [seat] }, "pipe seat"],
      [{ box: DRAFT, hasInputBox: false }, "cannot read this program's input box"],
    ] as const) {
      const world = draftWorld(options);
      const look = await lookAt(world);
      const press = await pressOn(world, idOf(options.box));
      expect(press, reason).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
      expect(press.kind === "refused" && press.failure.reason, reason).toContain(reason);
      expect(press.kind === "refused" && press.failure.reason, reason).toContain("nothing was typed");
      expect(look, reason).toEqual(press);
      expect(world.received(), reason).toEqual([]);
    }
  });

  test("a closing seat is BACKEND_DENIED with seat-closing and says nothing was typed", () => {
    expect(draftFailureOf({ kind: "seatClosing", seat, episode: CLOSING_EPISODE }, seat)).toEqual({
      code: "BACKEND_DENIED",
      reason: `seat-closing: seat ${seat} recorded its Done for seat_7 and its run is ending; start or resume it to send more; nothing was typed`,
    });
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
