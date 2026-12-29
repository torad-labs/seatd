import { afterAll, expect, test } from "bun:test";
import { endOwned } from "../acp/_acp-owned-processes.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { directClient } from "../stream/_direct-client.adapter.ts";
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
  expect(lines.map((line) => line.result)).toEqual([
    undefined,
    undefined,
    "unavailable",
    "unavailable",
    "unsupported",
  ]);
  expect(desktopCommand(JSON.stringify(frame))).toEqual({ kind: "submit", id: "a", parts: ["one", "two"] });
  expect(desktopCommand(JSON.stringify(steer))).toEqual({ kind: "steer", id: "a", parts: ["one", "two"] });
});

test("a mixed unsupported attachment never sends a truncated text-only message", async () => {
  const message = { role: "user", content: [{ type: "text", text: "one" }, { type: "image" }] };
  const { lines } = await directClient([{ type: "user", message, uuid: "b" }]);
  expect(lines[0]?.result).toBe("invalid");
});
