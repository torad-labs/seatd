import { expect, test } from "bun:test";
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

function answerLine(requestId: string, mcpResponse: Record<string, unknown>): string {
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      ...wireOf([["request_id", requestId]]),
      response: wireOf([["mcp_response", mcpResponse]]),
    },
  });
}

function requestIdOf(line: string | undefined): string {
  return String(sentRequest(line)[REQUEST_ID_KEY]);
}

test("a call is written to Desktop as a control_request mcp_message under an id of the launcher's own", async () => {
  const scene = sceneWith();

  const pending = scene.calls.forward("ccd_session_mgmt", SET_MODEL);

  expect(sentRequest(scene.written[0])).toEqual({
    type: "control_request",
    ...wireOf([["request_id", "seatd-pipe-model-id-1"]]),
    request: { subtype: "mcp_message", ...wireOf([["server_name", "ccd_session_mgmt"]]), message: SET_MODEL },
  });
  scene.calls.stop();
  expect(await pending).toBeUndefined();
});

test("a call resolves with the mcp_response of the answer that carries its id", async () => {
  const scene = sceneWith();

  const first = scene.calls.forward("ccd_session_mgmt", SET_MODEL);
  const second = scene.calls.forward("ccd_session_mgmt", { ...SET_MODEL, id: "m-2" });
  const [firstId, secondId] = [requestIdOf(scene.written[0]), requestIdOf(scene.written[1])];
  scene.calls.tryTakeAnswer(
    answerLine(secondId, { id: "m-2", result: { content: [{ type: "text", text: "two" }] } }),
  );
  scene.calls.tryTakeAnswer(
    answerLine(firstId, { id: "m-1", result: { content: [{ type: "text", text: "one" }] } }),
  );

  expect(firstId).not.toBe(secondId);
  expect(await first).toEqual({ id: "m-1", result: { content: [{ type: "text", text: "one" }] } });
  expect(await second).toEqual({ id: "m-2", result: { content: [{ type: "text", text: "two" }] } });
  scene.calls.stop();
});

test("a line that is not an answer to one of the launcher's own calls is left for the program", async () => {
  const scene = sceneWith();
  const pending = scene.calls.forward("ccd_session_mgmt", SET_MODEL);

  expect(scene.calls.tryTakeAnswer("not json")).toBe(false);
  expect(scene.calls.tryTakeAnswer('{"type":"assistant","message":{"content":[]}}')).toBe(false);
  expect(scene.calls.tryTakeAnswer(answerLine("req-from-the-program", { id: 1 }))).toBe(false);
  expect(scene.calls.tryTakeAnswer('{"type":"control_response","response":{"subtype":"success"}}')).toBe(
    false,
  );
  expect(
    scene.calls.tryTakeAnswer('{"type":"control_request","request_id":"seatd-pipe-model-id-1","request":{}}'),
  ).toBe(false);
  scene.calls.stop();
  expect(await pending).toBeUndefined();
});

test("an answer to an id the launcher never used is taken all the same, since the program never asked it", () => {
  const scene = sceneWith();

  expect(scene.calls.tryTakeAnswer(answerLine("seatd-pipe-model-never-sent", { id: 1 }))).toBe(true);
});

test("a call Desktop does not answer in time gives nothing and reports it through onError", async () => {
  const scene = sceneWith({ timeoutMs: TINY_TIMEOUT_MS });

  const answer = await scene.calls.forward("ccd_session_mgmt", SET_MODEL);

  expect(answer).toBeUndefined();
  expect(scene.errors).toHaveLength(1);
  expect(scene.errors[0]).toContain("seatd-pipe-model-id-1");
  expect(scene.errors[0]).toContain(`${TINY_TIMEOUT_MS}ms`);
});

test("a call's own timeout is used in place of the launcher's", async () => {
  const scene = sceneWith({ timeoutMs: 60_000 });

  const answer = await scene.calls.forward("ccd_session_mgmt", SET_MODEL, { timeoutMs: TINY_TIMEOUT_MS });

  expect(answer).toBeUndefined();
  expect(scene.errors[0]).toContain(`${TINY_TIMEOUT_MS}ms`);
});

test("a call that was answered in time reports nothing", async () => {
  const scene = sceneWith({ timeoutMs: TINY_TIMEOUT_MS });

  const pending = scene.calls.forward("ccd_session_mgmt", SET_MODEL);
  scene.calls.tryTakeAnswer(answerLine(requestIdOf(scene.written[0]), { id: "m-1" }));
  await pending;
  await Bun.sleep(TINY_TIMEOUT_MS * 2);

  expect(scene.errors).toEqual([]);
});

test("stopping the calls gives nothing to every call still waiting", async () => {
  const scene = sceneWith();
  const first = scene.calls.forward("ccd_session_mgmt", SET_MODEL);
  const second = scene.calls.forward("ccd_session_mgmt", SET_MODEL);

  scene.calls.stop();

  expect(await first).toBeUndefined();
  expect(await second).toBeUndefined();
  expect(scene.errors).toEqual([]);
});

test("a call made after the calls were stopped writes nothing and gives nothing", async () => {
  const scene = sceneWith();
  scene.calls.stop();

  expect(await scene.calls.forward("ccd_session_mgmt", SET_MODEL)).toBeUndefined();
  expect(scene.written).toEqual([]);
});
