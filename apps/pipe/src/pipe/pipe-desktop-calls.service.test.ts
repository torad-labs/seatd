import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-desktop-call-scene.ts";
import { wireOf } from "./_pipe-start-wire.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";

/*
 * The calls a Desktop pipe seat's launcher makes on Claude Desktop's own servers itself (32-pipe-seats.md section
 * 2.1), over the program's channel. `pipe-control.service.test.ts` already holds the `set_session_model` path through
 * the control verb, the refusal by a JSON-RPC error and the answer of a call that gave up; this holds the calls'
 * own contract.
 */

const TINY_TIMEOUT_MS = 30;
const REQUEST_ID_KEY = "request_id";
const SET_MODEL = {
  jsonrpc: "2.0",
  id: "m-1",
  method: "tools/call",
  params: {
    name: "set_session_model",
    arguments: wireOf([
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

function sceneWith(options: { readonly timeoutMs?: number } = {}): Scene {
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
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
  });
  return { calls, written, errors };
}

function sentRequest(line: string | undefined): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line ?? "null");
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("a line was written to Desktop");
  }
  return Object.fromEntries(Object.entries(parsed));
}

function requestIdOf(line: string | undefined): string {
  return String(sentRequest(line)[REQUEST_ID_KEY]);
}
test("launcher ids route out-of-order Desktop replies and cancel their deadlines", async () => {
  const scene = sceneWith({ timeoutMs: TINY_TIMEOUT_MS });
  const first = scene.calls.forward("ccd_session_mgmt", SET_MODEL);
  const second = scene.calls.forward("ccd_session_mgmt", { ...SET_MODEL, id: "m-2" });
  const [firstId, secondId] = [requestIdOf(scene.written[0]), requestIdOf(scene.written[1])];
  expect(sentRequest(scene.written[0])).toEqual({
    type: "control_request",
    ...wireOf([["request_id", "seatd-pipe-model-id-1"]]),
    request: { subtype: "mcp_message", ...wireOf([["server_name", "ccd_session_mgmt"]]), message: SET_MODEL },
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
  const silent = scene.calls.forward("ccd_session_mgmt", SET_MODEL);
  expect(await silent).toBeUndefined();
  expect(scene.errors).toEqual([
    `seatd-pipe: Desktop did not answer call seatd-pipe-model-id-3 within ${TINY_TIMEOUT_MS}ms`,
  ]);
  scene.calls.stop();
});

test("only owned answers are absorbed, including a single late reply while other calls wait for stop", async () => {
  const scene = sceneWith({ timeoutMs: 60_000 });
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
  const late = mcpReplyLine(requestIdOf(scene.written[2]), { id: "m-1" });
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
