import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { createPipeControl } from "./pipe-control.service.ts";
import type { DesktopRecord } from "./pipe-desktop.port.ts";
import { createStartSessionInterceptor } from "./pipe-start-session.service.ts";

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

test("desktopSetModel calls set_session_model with pickerModelIdOf even when proxy seat runs --acp", async () => {
  const bridge = pipeBindings.process.desktop.startSession;
  const toDesktop: string[] = [];
  const interceptor = createStartSessionInterceptor({
    bridge,
    writeToDesktop: (line: string): number => toDesktop.push(line),
    isInitiallyActive: false,
    uuid: (): string => "u-1",
  });
  const control = createPipeControl({
    desktopMcp: {
      bridge,
      forwardMcp: (serverName: string, message: DesktopRecord, options?: { readonly timeoutMs?: number }) =>
        interceptor.forwardMcp(serverName, message, options),
    },
    uuid: (): string => "u-1",
  });

  expect(control.capabilities()).toEqual(["desktop-set-model"]);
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
    interceptor.tryInterceptStdin(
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

test("desktopSetModel returns refused on explicit Desktop MCP error and transport on timeout", async () => {
  const bridge = pipeBindings.process.desktop.startSession;
  const toDesktop: string[] = [];
  const interceptor = createStartSessionInterceptor({
    bridge,
    writeToDesktop: (line: string): number => toDesktop.push(line),
    isInitiallyActive: true,
    uuid: (): string => "u-err",
  });
  const control = createPipeControl({
    desktopMcp: {
      bridge,
      forwardMcp: (serverName: string, message: DesktopRecord, options?: { readonly timeoutMs?: number }) =>
        interceptor.forwardMcp(serverName, message, options),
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
  interceptor.tryInterceptStdin(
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
  ).toMatchObject({ ok: false, errorKind: "transport" });
  interceptor.stop();
});
