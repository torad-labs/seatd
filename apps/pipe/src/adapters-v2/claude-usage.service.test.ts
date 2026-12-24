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

test("cost totals share a scope only across comparable results, ignoring copies unless the total advanced", async () => {
  const first = result(FIRST_USD);
  const next = result(NEXT_USD);
  const uuid = crypto.randomUUID();
  const repeated = result(FIRST_USD, { uuid });
  const later = result(LATER_USD);
  const unnamed = result(NEXT_USD, { uuid: "" });
  for (const [event, chunk, scopes] of [
    ["same session", first + next, ["same", "same"]],
    ["changed session", first + result(1, { session: "b" }) + next, ["same", "b:2", "same:3"]],
    ["missing cost", first + result(null) + next, ["same", "same:2"]],
    ["anonymous", first + unnamed + unnamed + later, ["same", "same:2", "same:2", "same:3"]],
    ["old copy", repeated + next + repeated + later, ["same", "same", "same"]],
    ["advanced copy", repeated + next + result(AHEAD_USD, { uuid }) + later, ["same", "same", "same:2"]],
  ] as const) {
    expect(await spendScopes(chunk), event).toEqual([...scopes]);
  }
});

function owned(frame: string, owner: string | null): string {
  return `${JSON.stringify({ ...JSON.parse(frame), ...Object.fromEntries([["user_message_uuid", owner]]) })}\n`;
}

const echoed = (uuid: string): string => `${JSON.stringify({ type: "user", uuid, isReplay: true })}\n`;

test("an unowned result forms a turn only when idle and cannot end another input's turn", async () => {
  const { driver } = claudeStreamAdapter("owner");
  await driver.initialize(1);
  const own = await driver.receive({ generation: 1, chunk: result(FIRST_USD) });
  expect(own.facts.map(({ name, payload }) => [name, payload.opener])).toEqual([
    ["turnOpened", null],
    ["turnEnded", null],
    ["usage", undefined],
  ]);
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
