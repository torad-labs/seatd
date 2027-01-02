import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endOwned } from "../acp/_acp-owned-processes.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { desktopArgs, openChat } from "../drivers/agy/_agy-stand-in-world.adapter.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import { desktopCommand } from "./desktop-operations.policy.ts";

/*
 * What Desktop sends that is no message of the person's, or not one that can be carried whole, makes AGY answer
 * nothing. Each is sent on a chat of the built pipe, and the next message is then the only one answered.
 */

const LIMIT_MS = 60_000;
setDefaultTimeout(LIMIT_MS);
afterAll(endOwned);

function resultsOf(frames: readonly JsonRecord[]): readonly unknown[] {
  return frames.filter((frame) => frame.type === "result").map((frame) => frame.result);
}

test("a waiting preview and a queued update cannot become new prompts", async () => {
  const chat = await openChat(desktopArgs);
  await chat.open();
  const preview = wireObject([
    ["uuid", "a"],
    ["text", "one"],
    ["image_count", 0],
  ]);
  await chat.request({ subtype: "set_message_waiting", waiting: true, messages: [preview] });
  const update = [
    ["subtype", "update_queued_message"],
    ["message_uuid", "a"],
    ["priority", "now"],
  ] as const;
  expect(await chat.request(wireObject(update))).toMatchObject({ subtype: "error" });
  expect(await chat.reply("next")).toBe("Gemini Helium · low: next");
  expect(resultsOf(chat.reading.frames)).toEqual(["Gemini Helium · low: next"]);
  await chat.close();
});

test("a mixed unsupported attachment never sends a truncated text-only message", async () => {
  const chat = await openChat(desktopArgs);
  await chat.open();
  const message = { role: "user", content: [{ type: "text", text: "one" }, { type: "image" }] };
  chat.send([
    ["type", "user"],
    ["uuid", "b"],
    ["message", message],
  ]);
  const refused = "seatd [invalid] Invalid input or address.";
  expect(await chat.end("b")).toMatchObject({
    [wireNames.isError]: true,
    [wireNames.numTurns]: 0,
    result: refused,
  });
  expect(await chat.reply("next")).toBe("Gemini Helium · low: next");
  expect(resultsOf(chat.reading.frames)).toEqual([refused, "Gemini Helium · low: next"]);
  await chat.close();
  // One of several parts that can all be carried is one message, sent now or in its turn.
  const content = [
    { type: "text", text: "one" },
    { type: "text", text: "two" },
  ];
  const frame = { type: "user", uuid: "a", message: { role: "user", content } };
  const steer = wireObject([...Object.entries(frame), ["send_now", true]]);
  expect(desktopCommand(JSON.stringify(frame))).toEqual({ kind: "submit", id: "a", parts: ["one", "two"] });
  expect(desktopCommand(JSON.stringify(steer))).toEqual({ kind: "steer", id: "a", parts: ["one", "two"] });
});
