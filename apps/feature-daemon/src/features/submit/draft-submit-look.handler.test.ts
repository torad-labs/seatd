import { expect, test } from "bun:test";
import { renderScreenHash } from "@seatd/protocol/wire-refusals";
import { type DraftWorld, draftWorld, ENTER, idOf, lookAt, pressOn, seat } from "./_draft-submit-world.ts";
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

test("a draft id follows only the visible text, and only the current id buys one Enter", async () => {
  for (const isScrolled of [false, true]) {
    const label = `scrolled=${isScrolled}`;
    const world = draftWorld({ box: DRAFT, isScrolled });
    const original = { id: idOf(DRAFT), text: DRAFT, scrolledPastStart: isScrolled };
    const shown = {
      kind: "reply",
      result: { outcome: "draft", enterPresses: 0, screenHash: hashNow(world), draft: original },
    } as const;
    expect(original.id, label).toMatch(LOWER_HEX_16);
    expect(await lookAt(world), label).toEqual(shown);
    expect(await lookAt(world), label).toEqual(shown);
    expect(world.received(), label).toEqual([]);
    expect(world.box(), label).toBe(DRAFT);

    world.setBox(OTHER);
    const changed = { id: idOf(OTHER), text: OTHER, scrolledPastStart: isScrolled };
    expect(changed.id, label).not.toBe(original.id);
    const current = { enterPresses: 0, screenHash: hashNow(world), draft: changed };
    expect(await lookAt(world), label).toEqual({ kind: "reply", result: { ...current, outcome: "draft" } });
    expect(await pressOn(world, original.id), label).toEqual({
      kind: "reply",
      result: { ...current, outcome: "draftChanged" },
    });
    expect(world.received(), label).toEqual([]);
    expect(world.box(), label).toBe(OTHER);
    expect(await pressOn(world, changed.id), label).toMatchObject({
      kind: "reply",
      result: { outcome: "submitted", enterPresses: 1 },
    });
    expect(world.received(), label).toEqual([ENTER]);
  }
});

test("look and press agree when no readable draft may be sent", async () => {
  for (const [label, options, outcome] of [
    ["empty", { box: "" }, "noDraft"],
    ["dialog", { box: DRAFT, view: "dialog" }, "dialog"],
    ["hidden", { box: DRAFT, view: "boxHidden" }, "inputHidden"],
    ["unreadable", { box: INPUT_UNAVAILABLE }, "inputHidden"],
  ] as const) {
    const world = draftWorld(options);
    const expected = {
      kind: "reply",
      result: { outcome, enterPresses: 0, screenHash: hashNow(world) },
    } as const;
    expect(await lookAt(world), label).toEqual(expected);
    expect(await pressOn(world, idOf(DRAFT)), label).toEqual(expected);
    expect(world.received(), label).toEqual([]);
  }
});
