import { expect, test } from "bun:test";
import type { DriverAction } from "./pipe-adapter.types.ts";
import { openAdapter } from "./pipe-profile.adapter.ts";
import { programAdapter } from "./program-adapter.service.ts";

const PEER = `
const requests = (await Bun.stdin.text()).trim().split("\\n").map(line => JSON.parse(line));
const send = id => console.log(JSON.stringify({ id, outcome: "Built", served: "r1" }));
send("unknown");
for (const request of requests.reverse()) {
  console.error(JSON.stringify(request));
  send(request.id);
  send(request.id);
}
`;

async function exchange(input: readonly string[]): Promise<{ replies: string; requests: string }> {
  const peer = Bun.spawn([process.execPath, "-e", PEER], {
    stdin: new Blob([...input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, replies, requests] = await Promise.all([
    peer.exited,
    new Response(peer.stdout).text(),
    new Response(peer.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(requests);
  }
  return { replies, requests };
}

function action(id: string): DriverAction {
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
  const next = await driver.act(second);
  const { requests, replies } = await exchange([...result.input, ...next.input]);
  expect(JSON.parse(requests.trim().split("\n").at(-1) ?? "null")).toEqual({
    id: "one",
    name: "build",
    arguments: { id: "participant", n: 2 },
    subject: "input",
    client: { namespace: "worker", snapshot: "r1" },
  });
  const diagnostic = await driver.receive({ generation: 1, stream: "stderr", chunk: replies });
  expect(diagnostic.facts).toEqual([]);
  const received = await driver.receive({ generation: 1, chunk: replies });
  expect(received.facts.map(({ payload }) => payload)).toEqual(
    [second, first].map(({ id, payload }) => ({
      id,
      receipt: { request: payload.request, application: `jsonl:${id}`, outcome: "Built", served: "r1" },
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
  const { input } = await driver.act(request);
  const pending = exchange(input);
  await driver.replace(2);
  const late = await driver.receive({ generation: 2, chunk: (await pending).replies });
  expect(late.facts).toEqual([]);
  await driver.close();
});
