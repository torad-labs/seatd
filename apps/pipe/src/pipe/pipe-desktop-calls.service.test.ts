import { expect, test } from "bun:test";
import { mcpReplyLine, parseSentMcp } from "./_pipe-desktop-call-scene.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";

/*
 * The calls a Desktop pipe seat's launcher makes on Claude Desktop's own servers itself
 * (docs/desktop-pipe-bridge.md), over the program's channel. `pipe-control.service.test.ts` already holds the
 * `set_session_model` path through the control verb, the refusal by a JSON-RPC error and the answer of a call that
 * gave up; this holds the calls' own contract.
 */

const TINY_TIMEOUT_MS = 30;
const SET_MODEL = {
  jsonrpc: "2.0",
  id: "m-1",
  method: "tools/call",
  params: {
    name: "set_session_model",
    arguments: Object.fromEntries([
      ["session_id", "local_x"],
      ["model", "claude-opus-5-5"],
    ]),
  },
};

interface Scene {
  readonly calls: DesktopCalls;
  readonly written: string[];
  readonly errors: string[];
}

function sceneOf(): Scene {
  const written: string[] = [];
  const errors: string[] = [];
  let counter = 0;
  const calls = createDesktopCalls({
    writeToDesktop: (line: string): void => {
      written.push(line);
    },
    onError: (line: string): void => {
      errors.push(line);
    },
    uuid: (): string => {
      counter += 1;
      return `id-${counter}`;
    },
  });
  return { calls, written, errors };
}

test("launcher ids route out-of-order Desktop replies and cancel their deadlines", async () => {
  const scene = sceneOf();
  const tiny = { timeoutMs: TINY_TIMEOUT_MS };
  const first = scene.calls.forward("ccd_session_mgmt", SET_MODEL, tiny);
  const second = scene.calls.forward("ccd_session_mgmt", { ...SET_MODEL, id: "m-2" }, tiny);
  const [firstId = "", secondId = ""] = scene.written.map((line) => parseSentMcp(line).requestId);
  expect(JSON.parse(scene.written[0] ?? "")).toEqual({
    type: "control_request",
    ...Object.fromEntries([["request_id", "seatd-pipe-model-id-1"]]),
    request: {
      subtype: "mcp_message",
      ...Object.fromEntries([["server_name", "ccd_session_mgmt"]]),
      message: SET_MODEL,
    },
  });
  scene.calls.tryTakeAnswer(
    mcpReplyLine(secondId, { id: "m-2", result: { content: [{ type: "text", text: "two" }] } }),
  );
  scene.calls.tryTakeAnswer(
    mcpReplyLine(firstId, { id: "m-1", result: { content: [{ type: "text", text: "one" }] } }),
  );

  expect(firstId).not.toBe(secondId);
  expect(await first).toEqual({ id: "m-1", result: { content: [{ type: "text", text: "one" }] } });
  expect(await second).toEqual({ id: "m-2", result: { content: [{ type: "text", text: "two" }] } });
  const silent = scene.calls.forward("ccd_session_mgmt", SET_MODEL, tiny);
  expect(await silent).toBeUndefined();
  expect(scene.errors).toEqual([
    `seatd-pipe: Desktop did not answer call seatd-pipe-model-id-3 within ${TINY_TIMEOUT_MS}ms`,
  ]);
  scene.calls.stop();
});

test("only owned answers are absorbed, including a single late reply while other calls wait for stop", async () => {
  const scene = sceneOf();
  const first = scene.calls.forward("ccd_session_mgmt", SET_MODEL);
  const second = scene.calls.forward("ccd_session_mgmt", SET_MODEL);
  const expired = scene.calls.forward("ccd_session_mgmt", SET_MODEL, { timeoutMs: TINY_TIMEOUT_MS });
  expect(scene.calls.tryTakeAnswer("not json")).toBe(false);
  expect(scene.calls.tryTakeAnswer('{"type":"assistant","message":{"content":[]}}')).toBe(false);
  expect(scene.calls.tryTakeAnswer(mcpReplyLine("req-from-the-program", { id: 1 }))).toBe(false);
  expect(scene.calls.tryTakeAnswer('{"type":"control_response","response":{"subtype":"success"}}')).toBe(
    false,
  );
  expect(
    scene.calls.tryTakeAnswer('{"type":"control_request","request_id":"seatd-pipe-model-id-1","request":{}}'),
  ).toBe(false);
  expect(scene.calls.tryTakeAnswer(mcpReplyLine("seatd-pipe-model-never-sent", { id: 1 }))).toBe(false);
  expect(await expired).toBeUndefined();
  const late = mcpReplyLine(parseSentMcp(scene.written[2] ?? "").requestId, { id: "m-1" });
  expect(scene.calls.tryTakeAnswer(late)).toBe(true);
  expect(scene.calls.tryTakeAnswer(late)).toBe(false);
  const before = [...scene.written];
  scene.calls.stop();

  expect(await first).toBeUndefined();
  expect(await second).toBeUndefined();
  expect(scene.errors).toEqual([
    `seatd-pipe: Desktop did not answer call seatd-pipe-model-id-3 within ${TINY_TIMEOUT_MS}ms`,
  ]);
  expect(await scene.calls.forward("ccd_session_mgmt", SET_MODEL)).toBeUndefined();
  expect(scene.written).toEqual(before);
});
