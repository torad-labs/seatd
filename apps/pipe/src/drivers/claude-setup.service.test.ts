import { expect, test } from "bun:test";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import type { PipeAdapter } from "./pipe-adapter.port.ts";

/* The setup request of a program that speaks Claude Code's stream is sent once, and settled by its own answer. */

const action = { generation: 1, actor: "owner", name: "initialize", payload: {} } as const;

function answer(id: string, fields: Readonly<Record<string, unknown>>): string {
  const response = { ...Object.fromEntries([["request_id", id]]), ...fields };
  return `${JSON.stringify({ type: "control_response", response })}\n`;
}
async function opened(): Promise<PipeAdapter> {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  return adapter;
}
/** What the adapter tells of a line its program wrote, the program being that of `generation`. */
async function settled(adapter: PipeAdapter, chunk: string, generation = 1): Promise<unknown[]> {
  const groups = await Promise.all(adapter.observers.map((reader) => reader.observe({ generation, chunk })));
  return groups.flat().map((fact) => [fact.name, fact.payload]);
}

test("the setup is asked of the program once, and everyone who asked is given its yes", async () => {
  const adapter = await opened();
  const first = await adapter.driver.act({ ...action, id: "one" });
  expect(first.outcome).toBe("accepted");
  expect(first.input.map((line): unknown => JSON.parse(line))).toEqual([
    {
      type: "control_request",
      ...Object.fromEntries([["request_id", "one"]]),
      request: { subtype: "initialize" },
    },
  ]);
  // Whoever asks while the program has not answered waits for the same answer, and nothing more is sent.
  expect(await adapter.driver.act({ ...action, id: "two" })).toMatchObject({
    outcome: "accepted",
    input: [],
  });
  expect(await settled(adapter, answer("another", { subtype: "success" }))).toEqual([]);
  // The answer names what the program was started with. Only its yes is recorded.
  const yes = answer("one", { subtype: "success", response: { account: { email: "a@b.example" } } });
  expect(await settled(adapter, yes)).toEqual([
    ["setup", { status: "ready", action: "one" }],
    ["setup", { status: "ready", action: "two" }],
  ]);
  // The same answer again settles nothing twice.
  expect(await settled(adapter, yes)).toEqual([]);
  // After the yes, whoever asks is told so at once and the program is not asked again.
  const later = await adapter.driver.act({ ...action, id: "three" });
  expect(later).toMatchObject({ outcome: "accepted", input: [] });
  expect(later.facts.map(({ name, payload }) => [name, payload])).toEqual([
    ["setup", { status: "ready", action: "three" }],
  ]);
});

test("a setup the program refuses fails in its own words, and may be asked again", async () => {
  const adapter = await opened();
  await adapter.driver.act({ ...action, id: "one" });
  const words = "already initialized";
  expect(await settled(adapter, answer("one", { subtype: "error", error: words }))).toEqual([
    ["setup", { status: "failed", action: "one", detail: words }],
  ]);
  const again = await adapter.driver.act({ ...action, id: "two" });
  expect(again.input).toHaveLength(1);
  expect(await settled(adapter, answer("two", { subtype: "error" }))).toEqual([
    ["setup", { status: "failed", action: "two", detail: "the program refused to set itself up" }],
  ]);
});

test("a setup the program never answered fails when the program is gone, and its successor is asked anew", async () => {
  const adapter = await opened();
  await adapter.driver.act({ ...action, id: "one" });
  const lost = await adapter.driver.replace(2);
  expect(lost.facts.map(({ payload }) => payload)).toEqual([
    { status: "failed", action: "one", detail: "the program ended before it answered" },
  ]);
  const next = await adapter.driver.act({ ...action, generation: 2, id: "two" });
  expect(next.input).toHaveLength(1);
  // The program before it is not the one that answers now.
  expect(await settled(adapter, answer("one", { subtype: "success" }), 2)).toEqual([]);
  expect(await settled(adapter, answer("two", { subtype: "success" }), 2)).toEqual([
    ["setup", { status: "ready", action: "two" }],
  ]);
});
