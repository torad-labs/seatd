import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import { observe } from "./pipe-adapter.contract.ts";

/* Which messages an answer is for, as its own lines say it. The lines are Claude Code 2.1.355's. */

const INPUT = { generation: 1, actor: "owner", name: "input", payload: { text: "hi" } };
const BEGUN = { type: "stream_event", event: { type: "message_start" } };
const OVER = { type: "result", subtype: "success", result: "done" };
const TOOL = { type: "tool_use", id: "c", name: "Read", input: { path: "a" } };

/** A line of the answer to these messages, the last of which names it. */
function answering(line: Fields, ...inputs: readonly string[]): Fields {
  return {
    ...line,
    ...Object.fromEntries([
      ["user_message_uuid", inputs.at(-1)],
      ["user_message_uuids", inputs],
    ]),
  };
}

function echoOf(uuid: string): Fields {
  return { type: "user", uuid, isReplay: true };
}

/** A session, and every fact it told. */
async function session(): Promise<{
  readonly told: AdapterFact[];
  send(id: string): Promise<void>;
  hear(...frames: readonly Fields[]): Promise<readonly Fields[]>;
}> {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const told: AdapterFact[] = [];
  return {
    told,
    send: async (id: string): Promise<void> => {
      told.push(...(await adapter.driver.act({ ...INPUT, id })).facts);
    },
    hear: async (...frames): Promise<readonly Fields[]> => {
      const facts = await observe(adapter, frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
      told.push(...facts);
      return facts.map(({ name, payload }) => ({ name, ...payload }));
    },
  };
}

test("a program's message that starts a turn is not echoed, and its answer opens the turn under it", async () => {
  const { told, send, hear } = await session();
  await send("ci");
  expect(await hear(answering(BEGUN, "ci"))).toMatchObject([
    { name: "turnOpened", opener: "ci", turn: "1:turn:1" },
    { name: "input", input: "ci", status: "entered", turn: "1:turn:1" },
  ]);
  expect(await hear({ type: "assistant", message: { content: [TOOL] } })).toMatchObject([
    { name: "toolStarted", turn: "1:turn:1" },
  ]);
  // A person writes meanwhile: their words join the program's turn, which its own result ends.
  await send("person");
  expect(await hear(echoOf("person"))).toMatchObject([{ name: "input", status: "absorbed" }]);
  const ended = await hear(answering(OVER, "ci"));
  expect(ended.find(({ name }) => name === "turnEnded")).toMatchObject({
    opener: "ci",
    contributors: ["person"],
    status: "succeeded",
    reply: "done",
  });
  expect(verifyInterfaceConformance(told, ["conversation@1", "tool@1"])).toMatchObject({ ok: true });
});

test("messages that waited together are one turn, ended by the result that lists them", async () => {
  const { told, send, hear } = await session();
  await send("first");
  await send("second");
  const both = ["first", "second"];
  const facts = await hear(echoOf("first"), answering(BEGUN, ...both), answering(OVER, ...both));
  expect(facts.filter(({ name }) => name !== "usage")).toMatchObject([
    { name: "turnOpened", opener: "first" },
    { name: "input", input: "first", status: "entered" },
    { name: "input", input: "second", status: "absorbed" },
    { name: "turnEnded", opener: "first", contributors: ["second"], status: "succeeded" },
  ]);
  expect(verifyInterfaceConformance(told, ["conversation@1"])).toMatchObject({ ok: true });
});
