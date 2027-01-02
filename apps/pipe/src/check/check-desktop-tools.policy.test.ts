import { expect, test } from "bun:test";
import { type Asked, askedOfDesktop } from "./_check-desktop-scene.ts";
import { answerOn, type CardChoice, shownCards } from "./check-card.policy.ts";

/*
 * The stand-in keeps Desktop's rule, or the check could not tell a translator that skips Desktop's hook from one that
 * runs it: only a call that carries an id the hook was given is taken, once, and a card's allow counts for nothing.
 * And it answers the card of a change that waits as the scenario's person does, and no other way: it waits where it
 * was told nothing, answers only the card written for a held message where it was told a choice, and leaves the card
 * that stays after `Wait` open, or the check would end the wait it is there to watch.
 */

const TAKEN = "Started the session";
const REFUSED = "The app did not get the user's approval for this place";

function lastAnswer(requests: readonly Asked[]): string {
  return JSON.stringify(askedOfDesktop(0, requests).at(-1)?.record);
}

/** The label the stand-in picked on each card of a change, in the cards' order; none for a card it left open. */
function picksOf(requests: readonly Asked[], choice?: CardChoice): readonly (string | undefined)[] {
  const seen = askedOfDesktop(0, requests, choice);
  return shownCards(seen).map((card) => answerOn(seen, card)?.label);
}

test("a call that carries the id the hook was given is taken, once", () => {
  const taken: readonly Asked[] = [
    { kind: "hook", id: "t-1" },
    { kind: "call", id: "t-1" },
  ];

  expect(lastAnswer(taken)).toContain(TAKEN);
  expect(lastAnswer([...taken, { kind: "call", id: "t-1" }])).toContain(REFUSED);
});

test("a call the hook was not run for is refused in Desktop's words, a card's allow or not", () => {
  const call: Asked = { kind: "call", id: "t-1" };

  expect(lastAnswer([call])).toContain(REFUSED);
  expect(lastAnswer([{ kind: "card", id: "t-1" }, call])).toContain(REFUSED);
  expect(lastAnswer([{ kind: "hook", id: "t-2" }, call])).toContain(REFUSED);
  expect(lastAnswer([{ kind: "hook", id: "t-1" }, { kind: "call" }])).toContain(REFUSED);
});

test("the hook answers nothing more, a card is allowed with the call's arguments, a change's as its person does", () => {
  const [, hooked] = askedOfDesktop(0, [{ kind: "hook", id: "t-1" }]);
  expect(hooked?.record.response).toMatchObject({ subtype: "success", response: {} });

  const [, card] = askedOfDesktop(0, [{ kind: "card", id: "t-1" }]);
  expect(card?.record.response).toMatchObject({
    response: { behavior: "allow", updatedInput: { cwd: "/tmp" } },
  });

  const keep = "Keep current settings";
  const send = "Send with Gem 4 Carbon";
  const first: Asked = { kind: "change", labels: ["Wait", "Switch now", keep] };
  const held: Asked = { kind: "change", labels: ["Wait", "Switch now", send] };
  const stays: Asked = { kind: "change", labels: ["Switch now", send] };
  expect(picksOf([first, { kind: "change", labels: ["Switch now", keep] }])).toEqual(["Wait", undefined]);
  expect(picksOf([first, held], "switchNow")).toEqual([undefined, "Switch now"]);
  expect(picksOf([first, held], "sendHeld")).toEqual([undefined, send]);
  expect(picksOf([first, held, stays], "wait")).toEqual([undefined, "Wait", undefined]);
});
