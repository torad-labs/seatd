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

function owned(frame: string, owner: string | null): string {
  return `${JSON.stringify({ ...JSON.parse(frame), ...Object.fromEntries([["user_message_uuid", owner]]) })}\n`;
}

const echoed = (uuid: string): string => `${JSON.stringify({ type: "user", uuid, isReplay: true })}\n`;

test("a result of no message in the open turn neither ends it nor is measured as its own", async () => {
  const { driver } = claudeStreamAdapter("owner");
  await driver.initialize(1);
  for (const id of ["first", "steer"]) {
    await driver.act({ generation: 1, id, actor: "owner", name: "input", payload: { text: id } });
  }
  const { facts } = await driver.receive({
    generation: 1,
    chunk:
      echoed("first") +
      echoed("steer") +
      owned(result(FIRST_USD), null) +
      owned(result(NEXT_USD), "steer") +
      owned(result(LATER_USD), "first"),
  });
  const [opened] = facts;
  const ended = facts.filter((fact) => fact.name === "turnEnded");
  expect(ended.map((fact) => fact.payload.opener)).toEqual(["first"]);
  expect(facts.filter((fact) => fact.name === "usage").map((fact) => fact.parents)).toEqual([
    [],
    [`${opened?.id}`],
    [`${ended[0]?.id}`],
  ]);
});

test("words erased by another answer's tool are not a reply of nothing, and a result that says its own is one", async () => {
  const said = (block: Readonly<Record<string, unknown>>): string =>
    `${JSON.stringify({ type: "assistant", message: { content: [block] } })}\n`;
  for (const [own, status, reply] of [
    ["", "incomplete", null],
    ["answer", "succeeded", "answer"],
  ] as const) {
    const { driver } = claudeStreamAdapter("owner");
    await driver.initialize(1);
    await driver.act({ generation: 1, id: "first", actor: "owner", name: "input", payload: { text: "go" } });
    const last = JSON.stringify({ ...JSON.parse(result(LATER_USD)), result: own });
    const { facts } = await driver.receive({
      generation: 1,
      chunk:
        echoed("first") +
        said({ type: "text", text: "answer" }) +
        said({ type: "tool_use", id: "t", name: "Bash", input: {} }) +
        owned(result(FIRST_USD), null) +
        owned(last, "first"),
    });
    expect(facts.find((fact) => fact.name === "turnEnded")?.payload).toMatchObject({ status, reply });
  }
});
