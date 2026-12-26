import { expect, test } from "bun:test";
import { type Asked, askedOfDesktop } from "./_check-desktop-scene.ts";

/*
 * The stand-in keeps Desktop's rule, or the check could not tell a translator that skips Desktop's hook from one that
 * runs it: only a call that carries an id the hook was given is taken, once, and a card's allow counts for nothing.
 */

const TAKEN = "Started the session";
const REFUSED = "The app did not get the user's approval for this place";

function lastAnswer(requests: readonly Asked[]): string {
  return JSON.stringify(askedOfDesktop(0, requests).at(-1)?.record);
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

test("in bypass mode the hook answers nothing more, and a card is allowed with the call's own arguments", () => {
  const [, hooked] = askedOfDesktop(0, [{ kind: "hook", id: "t-1" }]);
  expect(hooked?.record.response).toMatchObject({ subtype: "success", response: {} });

  const [, card] = askedOfDesktop(0, [{ kind: "card", id: "t-1" }]);
  expect(card?.record.response).toMatchObject({
    response: { behavior: "allow", updatedInput: { cwd: "/tmp" } },
  });
});
