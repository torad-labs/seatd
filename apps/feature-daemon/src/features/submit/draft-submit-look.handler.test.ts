import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { renderScreenHash } from "@seatd/protocol/wire-refusals";
import {
  type DraftWorld,
  draftWorld,
  idOf,
  lookAt,
  pressOn,
  seat,
  seatNamed,
} from "./_draft-submit-world.ts";
import { INPUT_UNAVAILABLE } from "./input-line.policy.ts";

/*
 * The first of `submitDraft`'s two calls, and what binds the second to it. A look never presses a key: it reports the
 * text in the box with its id, the first 16 hex digits of a digest of that text (SHA-256 in the daemon, pinned by the
 * e2e test; a stand-in here, since the feature reaches no runtime API). A press given that id presses only on
 * that same text, so text that changed in between (a person typing on, the program moving a queued message back) is
 * reported as it is now and never entered.
 */

const DRAFT = "fix the failing test";
const OTHER = "fix the failing test, then the docs";
const LOWER_HEX_16 = /^[0-9a-f]{16}$/u;

function hashNow(world: DraftWorld): string {
  const hash = world.screen.readHash(seat);
  if (!hash.ok) {
    throw new Error("the seat has no screen");
  }
  return renderScreenHash(hash.value);
}

function draftOf(reply: VerbReply): unknown {
  if (reply.kind !== "reply" || !isJsonObjectValue(reply.result)) {
    throw new Error(`expected a reply, got ${JSON.stringify(reply)}`);
  }
  return reply.result.draft;
}

describe("a look reports the box and presses nothing", () => {
  test("a drawn box holding text, with no dialog, is draft: its text as read and its id", async () => {
    const world = draftWorld({ box: DRAFT });
    const reply = await lookAt(world);
    expect(reply).toEqual({
      kind: "reply",
      result: {
        outcome: "draft",
        enterPresses: 0,
        screenHash: hashNow(world),
        draft: { id: idOf(DRAFT), text: DRAFT, scrolledPastStart: false },
      },
    });
    expect(idOf(DRAFT)).toMatch(LOWER_HEX_16);
    expect(world.received()).toEqual([]);
    expect(world.box()).toBe(DRAFT);
  });

  test("the id is the text's: the same text looks the same twice, and other text looks different", async () => {
    const world = draftWorld({ box: DRAFT });
    const first = draftOf(await lookAt(world));
    const second = draftOf(await lookAt(world));
    world.setBox(OTHER);
    const third = draftOf(await lookAt(world));
    expect(second).toEqual(first);
    expect(third).toEqual({ id: idOf(OTHER), text: OTHER, scrolledPastStart: false });
    expect(idOf(OTHER)).not.toBe(idOf(DRAFT));
    expect(world.received()).toEqual([]);
  });

  test("an empty box is noDraft", async () => {
    const world = draftWorld({ box: "" });
    expect(await lookAt(world)).toEqual({
      kind: "reply",
      result: { outcome: "noDraft", enterPresses: 0, screenHash: hashNow(world) },
    });
    expect(world.received()).toEqual([]);
  });

  test("a dialog with focus is dialog, and the draft behind it is not reported as one that can go", async () => {
    const world = draftWorld({ box: DRAFT, view: "dialog" });
    expect(await lookAt(world)).toEqual({
      kind: "reply",
      result: { outcome: "dialog", enterPresses: 0, screenHash: hashNow(world) },
    });
    expect(world.received()).toEqual([]);
  });

  test("no box drawn, or a drawn box whose text cannot be read, is inputHidden", async () => {
    const hidden = draftWorld({ box: DRAFT, view: "boxHidden" });
    const unreadable = draftWorld({ box: INPUT_UNAVAILABLE });
    expect(await lookAt(hidden)).toMatchObject({ result: { outcome: "inputHidden", enterPresses: 0 } });
    expect(await lookAt(unreadable)).toMatchObject({ result: { outcome: "inputHidden", enterPresses: 0 } });
    expect(hidden.received()).toEqual([]);
    expect(unreadable.received()).toEqual([]);
  });
});

describe("a look is refused as a press is", () => {
  test("a seat with no screen is the unknown-seat refusal", async () => {
    const world = draftWorld({ box: DRAFT });
    expect(await lookAt(world, seatNamed("ghost"))).toEqual({
      kind: "refused",
      failure: { code: "UNKNOWN_SEAT", reason: "no screen for seat: ghost" },
    });
  });

  test("a shell seat is refused before anything is read", async () => {
    const world = draftWorld({ box: "rm -rf build", shellSeats: [seat] });
    expect(await lookAt(world)).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
  });
});

describe("a press is bound to the text the look reported", () => {
  test("text that changed after the look is draftChanged, reported as it is now, and nothing is pressed", async () => {
    const world = draftWorld({ box: DRAFT });
    const seen = draftOf(await lookAt(world));
    world.setBox(OTHER);
    const reply = await pressOn(world, idOf(DRAFT));
    expect(seen).toEqual({ id: idOf(DRAFT), text: DRAFT, scrolledPastStart: false });
    expect(reply).toEqual({
      kind: "reply",
      result: {
        outcome: "draftChanged",
        enterPresses: 0,
        screenHash: hashNow(world),
        draft: { id: idOf(OTHER), text: OTHER, scrolledPastStart: false },
      },
    });
    expect(world.received()).toEqual([]);
    expect(world.box()).toBe(OTHER);
  });

  test("the new text's id, from the changed reply, presses it", async () => {
    const world = draftWorld({ box: OTHER });
    await pressOn(world, idOf(DRAFT));
    const reply = await pressOn(world, idOf(OTHER));
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "submitted", enterPresses: 1 } });
    expect(world.received()).toEqual(["\r"]);
  });

  test("a box emptied after the look is noDraft, and a dialog opened after it is dialog: nothing is pressed", async () => {
    const emptied = draftWorld({ box: "" });
    const covered = draftWorld({ box: DRAFT, view: "dialog" });
    expect(await pressOn(emptied, idOf(DRAFT))).toMatchObject({
      result: { outcome: "noDraft", enterPresses: 0 },
    });
    expect(await pressOn(covered, idOf(DRAFT))).toMatchObject({
      result: { outcome: "dialog", enterPresses: 0 },
    });
    expect(emptied.received()).toEqual([]);
    expect(covered.received()).toEqual([]);
  });
});

describe("a box scrolled past its draft's start: seatd reads only the rows shown", () => {
  test("a look reports those rows as a draft from a box scrolled past its start, with the id of those rows", async () => {
    const world = draftWorld({ box: DRAFT, isScrolled: true });
    expect(await lookAt(world)).toEqual({
      kind: "reply",
      result: {
        outcome: "draft",
        enterPresses: 0,
        screenHash: hashNow(world),
        draft: { id: idOf(DRAFT), text: DRAFT, scrolledPastStart: true },
      },
    });
    expect(world.received()).toEqual([]);
  });

  test("a changed draft in a scrolled box is reported as scrolled past its start too, and nothing is pressed", async () => {
    const world = draftWorld({ box: OTHER, isScrolled: true });
    expect(draftOf(await pressOn(world, idOf(DRAFT)))).toEqual({
      id: idOf(OTHER),
      text: OTHER,
      scrolledPastStart: true,
    });
    expect(world.received()).toEqual([]);
  });

  test("a press with the id of the rows shown is still allowed: the caller chose it knowing the box was scrolled", async () => {
    const world = draftWorld({ box: DRAFT, isScrolled: true });
    const reply = await pressOn(world, idOf(DRAFT));
    expect(reply).toMatchObject({ kind: "reply", result: { outcome: "submitted", enterPresses: 1 } });
    expect(world.received()).toEqual(["\r"]);
  });
});
