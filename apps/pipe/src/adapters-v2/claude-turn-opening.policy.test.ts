import { expect, test } from "bun:test";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import { observe } from "./pipe-adapter.contract.ts";

/* Whose words they are that come before anything says which message they answer. */

const INPUT = { generation: 1, id: "a", actor: "owner", name: "input", payload: { text: "hi" } };
const ECHO = { type: "user", uuid: "a", isReplay: true };

function says(text: string): Fields {
  return { type: "assistant", message: { content: [{ type: "text", text }] } };
}

function done(owner: string | null, result = ""): Fields {
  return {
    type: "result",
    subtype: "success",
    result,
    ...Object.fromEntries([["user_message_uuid", owner]]),
  };
}

/** How each turn ended, for a session that was sent one input before it said any of this. */
async function endings(...frames: readonly Fields[]): Promise<readonly Fields[]> {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  await adapter.driver.act(INPUT);
  const facts = await observe(adapter, frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
  return facts.filter(({ name }) => name === "turnEnded").map(({ payload }) => payload);
}

test("words another turn's result took leave neither turn an empty or a borrowed reply", async () => {
  expect(await endings(says("whose?"), done(null), ECHO, done("a"))).toMatchObject([
    { opener: null, status: "incomplete", reply: null, detail: "whose?" },
    { opener: "a", status: "incomplete", reply: null },
  ]);
});

test("a turn whose earlier words were taken still has what it says itself", async () => {
  expect(await endings(says("whose?"), done(null, "note"), ECHO, says("mine"), done("a"))).toMatchObject([
    { opener: null, status: "succeeded", reply: "note" },
    { opener: "a", status: "succeeded", reply: "mine" },
  ]);
  expect(await endings(says("whose?"), done(null, "note"), ECHO, done("a", "mine"))).toMatchObject([
    { opener: null },
    { opener: "a", status: "succeeded", reply: "mine" },
  ]);
});

test("words a later input's turn took are not missed when the first one's turn says nothing", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const hear = async (...frames: readonly Fields[]): Promise<readonly Fields[]> =>
    (await observe(adapter, frames.map((frame) => `${JSON.stringify(frame)}\n`).join("")))
      .filter(({ name }) => name === "turnEnded")
      .map(({ payload }) => payload);
  await adapter.driver.act(INPUT);
  await hear(says("whose?"));
  await adapter.driver.act({ ...INPUT, id: "b" });
  expect(await hear({ ...ECHO, uuid: "b" }, done("b"), ECHO, done("a"))).toMatchObject([
    { opener: "b", status: "incomplete" },
    { opener: "a", status: "incomplete", reply: null },
  ]);
});
