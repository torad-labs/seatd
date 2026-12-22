import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { claudeWire } from "./claude-stream-adapter.service.ts";

type Said = Readonly<Record<string, unknown>>;

const WINDOW_TOKENS = 4200;

async function openWire(): Promise<{
  said(frame: Said): readonly AdapterFact[];
  hears(...frames: readonly Said[]): Promise<readonly AdapterFact[]>;
  sends(id: string): Promise<void>;
}> {
  const wire = claudeWire("owner", new Set());
  const { driver } = wire.adapter;
  await driver.initialize(1);
  return {
    said: (frame: Said): readonly AdapterFact[] => wire.said(frame),
    hears: async (...frames: readonly Said[]): Promise<readonly AdapterFact[]> => {
      const chunk = frames.map((frame) => `${JSON.stringify(frame)}\n`).join("");
      return (await driver.receive({ generation: 1, chunk })).facts;
    },
    sends: async (id: string): Promise<void> => {
      await driver.act({ generation: 1, id, actor: "owner", name: "input", payload: { text: "hi" } });
    },
  };
}

function control(id: string, request: Fields): Said {
  return Object.fromEntries([
    ["type", "control_request"],
    ["request_id", id],
    ["request", request],
  ]);
}

function reply(id: string, response: Fields, subtype = "success"): Said {
  return {
    type: "control_response",
    response: Object.fromEntries([
      ["subtype", subtype],
      ["request_id", id],
      ["response", response],
    ]),
  };
}

function asking(id: string, tool: string): Said {
  return control(
    id,
    Object.fromEntries([
      ["subtype", "can_use_tool"],
      ["tool_name", tool],
      ["tool_use_id", `call-${id}`],
      ["input", {}],
    ]),
  );
}

function withdrawing(id: string, message: string): Said {
  return control(
    id,
    Object.fromEntries([
      ["subtype", "cancel_async_message"],
      ["message_uuid", message],
    ]),
  );
}

test("an answer the caller gives settles its prompt, by what the prompt was", async () => {
  const wire = await openWire();
  await wire.hears(
    asking("p1", "Bash"),
    asking("p2", "Bash"),
    asking("q", "AskUserQuestion"),
    asking("e", "Bash"),
  );
  const settled = [
    ...wire.said(reply("p1", { behavior: "allow" })),
    ...wire.said(reply("p2", { behavior: "deny" })),
    ...wire.said(reply("q", { behavior: "allow" })),
    ...wire.said(reply("e", {}, "error")),
  ];
  expect(settled.map((fact) => [fact.name, fact.payload.native, fact.payload.outcome])).toEqual([
    ["promptSettled", "p1", "allowed"],
    ["promptSettled", "p2", "denied"],
    ["promptSettled", "q", "answered"],
    ["promptSettled", "e", "withdrawn"],
  ]);
  expect(wire.said(reply("p1", { behavior: "allow" }))).toEqual([]);
});

test("a message is withdrawn only by the program's word on the request that asked for it", async () => {
  const wire = await openWire();
  await wire.sends("kept");
  await wire.sends("back");
  wire.said(withdrawing("w1", "kept"));
  wire.said(withdrawing("w2", "back"));
  expect(await wire.hears(reply("stale", { cancelled: true }))).toEqual([]);
  expect(await wire.hears(reply("w1", { cancelled: false }))).toEqual([]);
  const facts = await wire.hears(reply("w2", { cancelled: true }), reply("w2", { cancelled: true }));
  expect(facts.map((fact) => fact.payload)).toEqual([{ input: "back", status: "withdrawn" }]);
});

test("a window is measured by the reply to whoever asked its size, once", async () => {
  const wire = await openWire();
  wire.said(control("c", { subtype: "get_context_usage" }));
  const facts = await wire.hears(
    reply("other", { totalTokens: 1 }),
    reply("c", { totalTokens: WINDOW_TOKENS }),
    reply("c", { totalTokens: 2 }),
  );
  expect(facts.map((fact) => fact.payload)).toMatchObject([
    { quantity: WINDOW_TOKENS, measurement: "context", mode: "snapshot", provenance: "get_context_usage" },
  ]);
});

test("the caller's own stop is acknowledged in the turn it stopped, and never before one is open", async () => {
  const wire = await openWire();
  const stop = { subtype: "interrupt" };
  wire.said(control("early", stop));
  await wire.hears({ type: "assistant", message: { content: [] } });
  wire.said(control("s", stop));
  const facts = await wire.hears(reply("early", {}), reply("s", {}));
  expect(facts.map((fact) => fact.name)).toEqual(["interruptAcknowledged"]);
});
