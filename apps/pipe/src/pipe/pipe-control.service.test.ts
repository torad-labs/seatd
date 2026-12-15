import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { until } from "./_pipe-scene.ts";
import { createPipeControl, type PipeControlRunner } from "./pipe-control.service.ts";
import type { DesktopRecord } from "./pipe-desktop.port.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";
import { createRelay, type Relay } from "./pipe-relay.service.ts";

const SHORT_TIMEOUT_MS = 40;

function mcpReplyLine(requestId: string, mcpResponse: DesktopRecord): string {
  const bridge = pipeBindings.process.desktop.startSession;
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      ...bridge.wireObject([["request_id", requestId]]),
      response: bridge.wireObject([["mcp_response", mcpResponse]]),
    },
  });
}

function parseSentMcp(raw: string): {
  readonly requestId: string;
  readonly subtype: string | undefined;
  readonly serverName: string | undefined;
  readonly toolName: string | undefined;
  readonly toolArgs: DesktopRecord | undefined;
} {
  const bridge = pipeBindings.process.desktop.startSession;
  const parsed: unknown = JSON.parse(raw);
  if (!bridge.isJsonRecord(parsed)) {
    throw new Error("expected JSON record");
  }
  const requestId = bridge.stringField(parsed, "request_id") ?? "";
  const request = bridge.recordField(parsed, "request");
  const message = bridge.recordField(request, "message");
  const params = bridge.recordField(message, "params");
  return {
    requestId,
    subtype: bridge.stringField(request, "subtype"),
    serverName: bridge.stringField(request, "server_name"),
    toolName: bridge.stringField(params, "name"),
    toolArgs: bridge.recordField(params, "arguments"),
  };
}

test("desktopSetModel calls set_session_model with pickerModelIdOf even when the seat runs --acp", async () => {
  const bridge = pipeBindings.process.desktop.startSession;
  const toDesktop: string[] = [];
  const interceptor = createDesktopCalls({
    writeToDesktop: (line: string): number => toDesktop.push(line),
    uuid: (): string => "u-1",
  });
  const control = createPipeControl({
    desktopMcp: {
      bridge,
      forwardMcp: (serverName: string, message: DesktopRecord, options?: { readonly timeoutMs?: number }) =>
        interceptor.forward(serverName, message, options),
    },
    uuid: (): string => "u-1",
  });

  const pending = control.execute({
    id: "ctrl-1",
    kind: "desktopSetModel",
    hostSession: "local_target",
    model: "claude-opus-4-6[1m]",
  });
  const sent = parseSentMcp(toDesktop[0] ?? "");
  expect(sent.subtype).toBe("mcp_message");
  expect(sent.serverName).toBe("ccd_session_mgmt");
  expect(sent.toolName).toBe("set_session_model");
  expect(sent.toolArgs).toEqual({
    ...bridge.wireObject([["session_id", "local_target"]]),
    model: "claude-opus-4-6",
  });

  expect(
    interceptor.tryTakeAnswer(
      mcpReplyLine(sent.requestId, {
        jsonrpc: "2.0",
        id: "seatd-set-model-u-1",
        result: { content: [{ type: "text", text: "Model updated for local_target" }] },
      }),
    ),
  ).toBe(true);
  expect(await pending).toEqual({
    id: "ctrl-1",
    ok: true,
    via: "desktop",
    note: "Model updated for local_target",
  });
  interceptor.stop();
});

test("desktopSetModel returns refused on explicit Desktop MCP error, and a call that may still land on timeout", async () => {
  const bridge = pipeBindings.process.desktop.startSession;
  const toDesktop: string[] = [];
  const interceptor = createDesktopCalls({
    writeToDesktop: (line: string): number => toDesktop.push(line),
    uuid: (): string => "u-err",
  });
  const control = createPipeControl({
    desktopMcp: {
      bridge,
      forwardMcp: (serverName: string, message: DesktopRecord, options?: { readonly timeoutMs?: number }) =>
        interceptor.forward(serverName, message, options),
    },
    desktopTimeoutMs: SHORT_TIMEOUT_MS,
    uuid: (): string => "u-err",
  });

  const refusedCall = control.execute({
    id: "ctrl-err",
    kind: "desktopSetModel",
    hostSession: "local_target",
    model: "bad-model",
  });
  const sent = parseSentMcp(toDesktop[0] ?? "");
  interceptor.tryTakeAnswer(
    mcpReplyLine(sent.requestId, {
      jsonrpc: "2.0",
      id: "seatd-set-model-u-err",
      result: { isError: true, content: [{ type: "text", text: 'Unknown model "bad-model"' }] },
    }),
  );
  expect(await refusedCall).toEqual({
    id: "ctrl-err",
    ok: false,
    reason: 'Unknown model "bad-model"',
    errorKind: "refused",
  });

  expect(
    await control.execute({
      id: "ctrl-to",
      kind: "desktopSetModel",
      hostSession: "local_target",
      model: "claude-opus-4-6",
    }),
  ).toMatchObject({ ok: false, errorKind: "uncertain", reason: expect.stringContaining("may still switch") });
  interceptor.stop();
});

function desktopScene(options?: { readonly desktopTimeoutMs?: number; readonly relay?: Relay }): {
  readonly control: PipeControlRunner;
  readonly interceptor: DesktopCalls;
  readonly toDesktop: string[];
} {
  const bridge = pipeBindings.process.desktop.startSession;
  const toDesktop: string[] = [];
  const interceptor = createDesktopCalls({
    writeToDesktop: (line: string): number => toDesktop.push(line),
    uuid: (): string => "u-scene",
  });
  const control = createPipeControl({
    desktopMcp: {
      bridge,
      forwardMcp: (
        serverName: string,
        message: DesktopRecord,
        callOptions?: { readonly timeoutMs?: number },
      ) => interceptor.forward(serverName, message, callOptions),
    },
    uuid: (): string => "test",
    ...(options?.relay !== undefined && { relay: options.relay }),
    ...(options?.desktopTimeoutMs !== undefined && { desktopTimeoutMs: options.desktopTimeoutMs }),
  });
  return { control, interceptor, toDesktop };
}

test("Desktop's answer to a set_session_model call that already gave up is never passed to the program", async () => {
  const scene = desktopScene({ desktopTimeoutMs: SHORT_TIMEOUT_MS });
  const outcome = await scene.control.execute({
    id: "ctrl-late",
    kind: "desktopSetModel",
    hostSession: "local_target",
    model: "claude-opus-4-6",
  });
  expect(outcome).toMatchObject({ ok: false, errorKind: "uncertain" });
  const sent = parseSentMcp(scene.toDesktop[0] ?? "");
  const late = mcpReplyLine(sent.requestId, { jsonrpc: "2.0", id: "x", result: { content: [] } });
  expect(scene.interceptor.tryTakeAnswer(late)).toBe(true);
  scene.interceptor.stop();
});

test("a seat offers to call Desktop only once Desktop's first line has gone to its program", async () => {
  const relay = createRelay({ write: (): void => undefined, end: (): void => undefined });
  const scene = desktopScene({ relay });
  expect(scene.control.capabilities()).not.toContain("desktop-set-model");
  expect(scene.control.capabilities()).not.toContain("pipe-set-model");
  const caller = Promise.withResolvers<void>();
  const pumping = relay.pump(
    (async function* callerInput(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode('{"type":"control_request","request_id":"init","request":{}}\n');
      await caller.promise;
    })(),
  );
  await until(() => relay.hasFirstLine(), "Desktop's first line reached the program");
  expect(scene.control.capabilities()).toContain("desktop-set-model");
  caller.resolve();
  await pumping;
  scene.interceptor.stop();
});

test("Desktop's JSON-RPC error says why a switch was refused, and a suffix alone names no model", async () => {
  const scene = desktopScene();
  const refusing = scene.control.execute({
    id: "ctrl-rpc",
    kind: "desktopSetModel",
    hostSession: "local_target",
    model: "claude-opus-4-6",
  });
  const sent = parseSentMcp(scene.toDesktop[0] ?? "");
  scene.interceptor.tryTakeAnswer(
    mcpReplyLine(sent.requestId, {
      jsonrpc: "2.0",
      id: "seatd-set-model-test",
      error: { code: -32_602, message: "No such session" },
    }),
  );
  expect(await refusing).toEqual({
    id: "ctrl-rpc",
    ok: false,
    reason: "No such session",
    errorKind: "refused",
  });

  expect(
    await scene.control.execute({
      id: "ctrl-bare",
      kind: "desktopSetModel",
      hostSession: "local_t",
      model: "[1m]",
    }),
  ).toMatchObject({ ok: false, errorKind: "refused" });
  expect(scene.toDesktop).toHaveLength(1);
  scene.interceptor.stop();
});

test("an outer Desktop denial is a refusal, not an unanswered model change", async () => {
  const scene = desktopScene();
  const pending = scene.control.execute({
    id: "model",
    kind: "desktopSetModel",
    hostSession: "self",
    model: "opus",
  });
  const sent = parseSentMcp(scene.toDesktop[0] ?? "");
  expect(sent.toolArgs?.session_id).toBe("self");
  const response = Object.fromEntries([
    ["request_id", sent.requestId],
    ["subtype", "error"],
    ["error", "User declined"],
  ]);
  scene.interceptor.tryTakeAnswer(JSON.stringify({ type: "control_response", response }));
  expect(await pending).toMatchObject({ ok: false, reason: "User declined", errorKind: "refused" });
  scene.interceptor.stop();
});

test.each([
  { id: "wrong", result: { content: [{ type: "text", text: "Success elsewhere" }] } },
  { id: "seatd-set-model-test", result: {} },
])("an unconfirmed tool result cannot certify a model change: %j", async (reply) => {
  const scene = desktopScene();
  const pending = scene.control.execute({
    id: "model",
    kind: "desktopSetModel",
    hostSession: "self",
    model: "opus",
  });
  const sent = parseSentMcp(scene.toDesktop[0] ?? "");
  scene.interceptor.tryTakeAnswer(mcpReplyLine(sent.requestId, reply));
  expect(await pending).toMatchObject({ ok: false, errorKind: "uncertain" });
  scene.interceptor.stop();
});
