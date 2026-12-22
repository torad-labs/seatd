import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { openDesktop, TURN, told } from "./_desktop-session.ts";
import { makeFact } from "./_translator-test-fixtures.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";

/* What a result says its turn used, whether the program tells each amount by itself or the total so far. */

const NEXT = "1:t2";
const FIRST_TOTAL = 25;
const SECOND_TOTAL = 7;
const ADDED = 45;
const ADDED_UP = 35;
const SPENT = 3;
const TOOK_MS = 2040;
const TIME = { measurement: "time", scope: "session" } as const;

function used(turn: string, more: Fields): AdapterFact {
  const payload = { unit: "tokens", scope: turn, measurement: "tokens", mode: "cumulative", provenance: "p" };
  return makeFact("use", "usage", { payload: { ...payload, ...more }, parents: [`open ${turn}`] });
}

/** Runs a turn that uses what `uses` say, and gives its result. */
async function resultOf(session: TranslatorSession, turn: string, uses: readonly Fields[]): Promise<Fields> {
  const sealed = { contributors: [], unconfirmed: [], status: "succeeded", reply: "" };
  const frames = await told(session, [
    makeFact(`open ${turn}`, "turnOpened", { payload: { turn, opener: null } }),
    ...uses.map((use) => used(turn, use)),
    makeFact(`end ${turn}`, "turnEnded", { payload: { turn, opener: null, ...sealed } }),
  ]);
  return frames.find((frame) => frame.type === "result") ?? {};
}

function tokens(result: Fields): unknown {
  return result.seatd_usage_tokens;
}

test("a turn's own running total counts once however often it is told", async () => {
  const session = await openDesktop();
  expect(
    tokens(
      await resultOf(session, TURN, [{ quantity: 10 }, { quantity: FIRST_TOTAL }, { quantity: FIRST_TOTAL }]),
    ),
  ).toBe(FIRST_TOTAL);
  expect(tokens(await resultOf(session, NEXT, [{ quantity: SECOND_TOTAL }]))).toBe(SECOND_TOTAL);
});

test("a session's running total gives each turn what it added, and none what nobody can tell", async () => {
  const session = await openDesktop();
  const scope = "session";
  // It may count what the session used before anybody listened.
  expect(tokens(await resultOf(session, TURN, [{ scope, quantity: 100 }]))).toBeUndefined();
  expect(
    tokens(
      await resultOf(session, NEXT, [
        { scope, quantity: 130 },
        { scope, quantity: 145 },
      ]),
    ),
  ).toBe(ADDED);
});

test("amounts told one by one add up", async () => {
  const session = await openDesktop();
  const mode = "incremental";
  expect(
    tokens(
      await resultOf(session, TURN, [
        { mode, quantity: 10 },
        { mode, quantity: 25 },
      ]),
    ),
  ).toBe(ADDED_UP);
  const spent = { mode, measurement: "spend", unit: "USD" };
  await resultOf(session, NEXT, [
    { ...spent, quantity: 1 },
    { ...spent, quantity: 2 },
  ]);
  expect((await resultOf(session, "1:t3", [])).total_cost_usd).toBe(SPENT);
});

test("a time is told in milliseconds whatever unit it came in, and not at all in one nobody knows", async () => {
  const session = await openDesktop();
  const mode = "incremental";
  const uses = [
    { ...TIME, mode, quantity: 2, unit: "s" },
    { ...TIME, mode, quantity: 40, unit: "ms" },
    { ...TIME, mode, quantity: 3, unit: "fortnights" },
  ];
  expect((await resultOf(session, TURN, uses)).duration_ms).toBe(TOOK_MS);
});
