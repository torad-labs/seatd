import { expect, test } from "bun:test";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";

const FIRST_USD = 41;
const NEXT_USD = 42;
const AHEAD_USD = 401;
const LATER_USD = 50;

function result(
  usd: number | null,
  options: { readonly session?: string; readonly uuid?: string } = {},
): string {
  const { session = "same", uuid = crypto.randomUUID() } = options;
  return `${JSON.stringify(
    Object.fromEntries([
      ["type", "result"],
      ["subtype", "success"],
      ["uuid", uuid],
      ["session_id", session],
      ["total_cost_usd", usd],
      ["result", "done"],
    ]),
  )}\n`;
}

async function spendScopes(chunk: string): Promise<readonly unknown[]> {
  const { driver } = claudeStreamAdapter("owner");
  await driver.initialize(1);
  const { facts } = await driver.receive({ generation: 1, chunk });
  return facts.filter((fact: AdapterFact) => fact.name === "usage").map((fact) => fact.payload.scope);
}

test("totals are comparable, and share a scope, until something breaks their chain", async () => {
  expect(await spendScopes(result(FIRST_USD) + result(NEXT_USD))).toEqual(["same", "same"]);
  // Another session came between.
  expect(await spendScopes(result(FIRST_USD) + result(1, { session: "b" }) + result(NEXT_USD))).toEqual([
    "same",
    "b:2",
    "same:3",
  ]);
  // A result with no total, then one with no identity.
  expect(await spendScopes(result(FIRST_USD) + result(null) + result(NEXT_USD))).toEqual(["same", "same:2"]);
  const unnamed = result(NEXT_USD, { uuid: "" });
  expect(await spendScopes(result(FIRST_USD) + unnamed + unnamed + result(LATER_USD))).toEqual([
    "same",
    "same:2",
    "same:2",
    "same:3",
  ]);
});

test("a copy of a result breaks the chain only when it is ahead of the last total", async () => {
  const uuid = crypto.randomUUID();
  const first = result(FIRST_USD, { uuid });
  expect(await spendScopes(first + result(NEXT_USD) + first + result(LATER_USD))).toEqual([
    "same",
    "same",
    "same",
  ]);
  const ahead = result(AHEAD_USD, { uuid });
  expect(await spendScopes(first + result(NEXT_USD) + ahead + result(LATER_USD))).toEqual([
    "same",
    "same",
    "same:2",
  ]);
});

test("a result with nothing open before it is a turn of its own", async () => {
  const { driver } = claudeStreamAdapter("owner");
  await driver.initialize(1);
  const { facts } = await driver.receive({ generation: 1, chunk: result(FIRST_USD) });
  expect(facts.map((fact) => [fact.name, fact.payload.opener])).toEqual([
    ["turnOpened", null],
    ["turnEnded", null],
    ["usage", undefined],
  ]);
});
