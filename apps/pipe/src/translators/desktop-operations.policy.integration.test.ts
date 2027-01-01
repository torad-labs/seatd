import { afterAll, expect, test } from "bun:test";
import { endOwned } from "../acp/_acp-owned-processes.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { directClient } from "../stream/_direct-client.adapter.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import { desktopCommand } from "./desktop-operations.policy.ts";

afterAll(endOwned);

test("a waiting preview and a queued update cannot become new prompts", async () => {
  const controls = ["set_message_waiting", "update_queued_message"].map((subtype) =>
    wireObject([
      ["type", "control_request"],
      ["request_id", subtype],
      ["request", { subtype, priority: "now", messages: [{ uuid: "a", text: "one" }] }],
    ]),
  );
  const message = {
    role: "user",
    content: [
      { type: "text", text: "one" },
      { type: "text", text: "two" },
    ],
  };
  const frame = { type: "user", uuid: "a", message };
  const steer = wireObject([...Object.entries(frame), ["send_now", true]]);
  const { lines } = await directClient([...controls, frame, steer, { ...frame, priority: "later" }]);
  expect(lines.map((line) => line.type)).toEqual([
    "control_response",
    "control_response",
    "result",
    "result",
    "result",
  ]);
  for (const [i, id] of ["set_message_waiting", "update_queued_message"].entries()) {
    expect(lines[i]?.response).toMatchObject({ [wireNames.requestId]: id, subtype: "error" });
  }
  // AGY has not been opened, so none of the three has anywhere to go, the one for its queue included.
  expect(lines.some((row) => row.state === "refused")).toBe(false);
  for (const line of lines.slice(2)) {
    expect(line).toMatchObject({
      type: "result",
      [wireNames.isError]: true,
      [wireNames.numTurns]: 0,
      [wireNames.userMessageUuid]: "a",
      result: expect.stringContaining("seatd [unavailable] "),
    });
  }
  expect(desktopCommand(JSON.stringify(frame))).toEqual({ kind: "submit", id: "a", parts: ["one", "two"] });
  expect(desktopCommand(JSON.stringify(steer))).toEqual({ kind: "steer", id: "a", parts: ["one", "two"] });
});

test("a mixed unsupported attachment never sends a truncated text-only message", async () => {
  const message = { role: "user", content: [{ type: "text", text: "one" }, { type: "image" }] };
  const { lines } = await directClient([{ type: "user", message, uuid: "b" }]);
  expect(lines).toHaveLength(1);
  expect(lines.some((row) => row.state === "refused")).toBe(false);
  expect(lines[0]).toMatchObject({
    type: "result",
    [wireNames.userMessageUuid]: "b",
    [wireNames.isError]: true,
    [wireNames.numTurns]: 0,
    result: "seatd [invalid] Invalid input or address.",
  });
});
