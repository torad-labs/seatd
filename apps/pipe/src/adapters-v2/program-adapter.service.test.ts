import { expect, test } from "bun:test";
import { openAdapter } from "./pipe-profile.adapter.ts";
import { programAdapter } from "./program-adapter.service.ts";

function action(id: string) {
  const request = {
    payload: JSON.stringify({ subject: "input", arguments: { id: "participant", n: 2 } }),
    ticket: { client: "worker", revision: "r1", id: "private" },
  };
  return { id, actor: "owner", name: "build", generation: 1, payload: { id, request } };
}

test("a JSONL peer sees only domain input and its caller's partition; replies follow IDs, not order", async () => {
  const { driver } = programAdapter("jsonl", ["build"]);
  await driver.initialize(1);
  const first = action("one");
  const second = action("two");
  const result = await driver.act(first);
  expect(JSON.parse(result.input.join(""))).toEqual({
    id: "one",
    name: "build",
    arguments: { id: "participant", n: 2 },
    subject: "input",
    client: { namespace: "worker", snapshot: "r1" },
  });
  await driver.act(second);
  const reply = (id: string): string => `${JSON.stringify({ id, outcome: "Built", served: "r1" })}\n`;
  const diagnostic = await driver.receive({ generation: 1, stream: "stderr", chunk: reply("one") });
  expect(diagnostic.facts).toEqual([]);
  const received = await driver.receive({
    generation: 1,
    chunk: reply("unknown") + reply("two") + reply("two") + reply("one"),
  });
  expect(received.facts.map(({ payload }) => payload)).toEqual(
    [second, first].map(({ id, payload }) => ({
      id,
      receipt: { request: payload.request, application: "jsonl:" + id, outcome: "Built", served: "r1" },
    })),
  );
  await driver.close();
});

test("an invalid envelope and a late reply after replacement cannot complete an action", async () => {
  const adapter = await openAdapter({ kind: "program-jsonl", actions: ["build"] }, { owner: "owner" });
  if (!adapter) {
    throw new Error("Missing native adapter");
  }
  const { driver } = adapter;
  await driver.initialize(1);
  const request = action("a");
  expect((await driver.act({ ...request, id: "other" })).outcome).toBe("refused");
  await driver.act(request);
  await driver.replace(2);
  const late = await driver.receive({ generation: 2, chunk: '{"id":"a","outcome":"Built"}\n' });
  expect(late.facts).toEqual([]);
  await driver.close();
});
